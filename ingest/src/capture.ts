import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Page, Response } from "playwright-core";
import { ensureDir, resolveCaptureDir } from "./paths.js";
import type { BankName } from "./config.js";
import { log } from "./log.js";
import { attachPageLog, isThirdPartyNoise } from "./pageLog.js";
import type { PageRead } from "./pageReads.js";
import { openRunTrace, StepContext, type TraceWriter } from "./trace.js";

/** Santander's private-banking API host (Tibco) — most data calls the SPA makes go here. */
export const API_HOST_FRAGMENT = "api-dsk.santander.cl";

/**
 * Santander's Apigee host: the checking-account transactions call
 * (`/account_balances_transactions_and_withholdings_retail/v1/current-accounts/transactions`)
 * goes here since the SPA switched it off Tibco; the Tibco twin (`mvtosYDeposiDocCtas`) is its
 * fallback. Recorded alongside the Tibco host since 2026-10-09 so the dollar account's rows can
 * be captured. Headers are never recorded (the Apigee call carries a bearer token).
 */
export const OPENBANKING_HOST_FRAGMENT = "openbanking.santander.cl";

/** Every host a Santander session's data calls go to. */
export const SANTANDER_API_HOST_FRAGMENTS = [API_HOST_FRAGMENT, OPENBANKING_HOST_FRAGMENT] as const;

export type ApiCall = {
  /** Endpoint basename, e.g. "consultaUltimosMovimientos". */
  endpoint: string;
  url: string;
  status: number;
  requestBody: unknown;
  responseBody: unknown;
  /** When the response arrived (ISO) — the moment a snapshot endpoint's figures describe. */
  receivedAt: string;
  /** The runner step that was active when the call landed (set by the step runner). */
  step?: string;
  /** The step context frames at that moment («card ·0001 › currency USD»). */
  context?: string;
};

/**
 * Records every API call the page makes, and (in capture mode) writes request/response pairs plus
 * screenshots to disk. The first supervised run is what turns the remaining unknowns — exact
 * `Importe` formatting, how many cards the swiper holds, whether a currency needs its own click —
 * into files we can read instead of guessing at.
 */
export class Recorder {
  readonly calls: ApiCall[] = [];
  private readonly dir: string | null;
  private seq = 0;
  private secrets: string[] = [];
  /** URLs not recorded while set (calls that carry a session token in their query string). */
  private muted: ((url: string) => boolean) | null = null;

  private readonly hostFragments: readonly string[] | null;
  /** What each scraper loop is doing now; read by the step boundary for errors and by the trace. */
  readonly context = new StepContext();
  /** Figures read from the page beside their API answers this run (evidence; the trace summary lists them). */
  readonly pageReads: PageRead[] = [];
  /** The runner step in progress; calls recorded meanwhile carry it. */
  currentStep: string | null = null;
  /** Always-on trace of this run (null in tests or with `NW_TRACES=0`). */
  readonly trace: TraceWriter | null;

  /**
   * @param hostFragments restrict recording to these API hosts (Santander's calls go to two).
   *   Omit to record every XHR/fetch instead — the right default when the bank's API hosts are not
   *   yet known, which is exactly the situation a first capture run is meant to resolve.
   */
  constructor(
    readonly captureEnabled: boolean,
    runStamp: string,
    bank: BankName,
    hostFragments?: string | readonly string[],
  ) {
    this.dir = captureEnabled ? ensureDir(path.join(resolveCaptureDir(bank), runStamp)) : null;
    this.hostFragments = hostFragments === undefined ? null : typeof hostFragments === "string" ? [hostFragments] : hostFragments;
    this.trace = openRunTrace(bank, runStamp);
  }

  /** Whether a response from `url` is recorded under this recorder's host filter (no filter: every URL). */
  recordsUrl(url: string): boolean {
    return this.hostFragments === null || this.hostFragments.some((fragment) => url.includes(fragment));
  }

  get captureDir(): string | null {
    return this.dir;
  }

  /**
   * Strings that must never reach a capture file — a login POST carries the password in its body.
   * Replaced in everything recorded from here on, in memory and on disk.
   */
  redactSecrets(secrets: string[]): void {
    this.secrets = secrets.filter((s) => s.length > 0);
  }

  /**
   * Stop recording the responses whose URL `skip` matches, until called again with null: for calls
   * that carry a secret the recorder cannot know (a session token in a query string). Meanwhile
   * every line the page log writes (a console message names a failed request's URL) has such a URL
   * cut at its query string.
   */
  muteUrls(skip: ((url: string) => boolean) | null): void {
    this.muted = skip;
  }

  private redact<T>(value: T): T {
    if (value == null) return value;
    const muted = this.muted;
    if (this.secrets.length === 0 && muted == null) return value;
    let text = JSON.stringify(value);
    if (muted != null) {
      // Inside the JSON text a URL runs to the string's closing quote or a space (escapes included).
      text = text.replace(/https?:\/\/(?:[^\s"\\]|\\.)+/g, (url) => (muted(url) ? `${url.split("?")[0] ?? ""}?«redacted»` : url));
    }
    // As JSON-escaped, and as URL-encoded (a form-encoded login body; `+` for spaces too).
    for (const s of this.secrets) {
      for (const form of [s, encodeURIComponent(s), encodeURIComponent(s).replace(/%20/g, "+")]) {
        text = text.split(JSON.stringify(form).slice(1, -1)).join("«redacted»");
      }
    }
    // json-ok: deep clone of the value this method just stringified
    return JSON.parse(text) as T;
  }

  attach(page: Page): void {
    // The whole session's request events and console errors, beside the calls recorded below.
    if (this.trace) attachPageLog(page, this.trace, { step: () => this.currentStep, redact: (value) => this.redact(value) });
    page.on("response", (response) => {
      // Recording is observation, never the job. A failure here would surface as an unhandled
      // rejection from the event handler and kill the whole run — log it and carry on instead.
      void this.record(response).catch((err: unknown) => {
        log(`capture skipped (${err instanceof Error ? err.message.split("\n")[0] : String(err)})`);
      });
    });
  }

  private async record(response: Response): Promise<void> {
    const url = response.url();
    if (this.muted?.(url)) return;
    if (this.hostFragments !== null) {
      if (!this.recordsUrl(url)) return;
    } else {
      const kind = response.request().resourceType();
      if (kind !== "xhr" && kind !== "fetch") return;
      if (isThirdPartyNoise(url)) return;
    }
    const endpoint = url.split("?")[0]?.split("/").pop() ?? "unknown";
    const receivedAt = new Date().toISOString();
    let responseBody: unknown = null;
    let requestBody: unknown = null;
    try {
      responseBody = await response.json();
    } catch {
      // Non-JSON payloads (PDF bytes, redirects) are recorded by status only.
      responseBody = null;
    }
    try {
      const raw = response.request().postData();
      // json-ok: recorded as observed for the capture file; not JSON keeps the raw text
      requestBody = raw ? (JSON.parse(raw) as unknown) : null;
    } catch {
      requestBody = response.request().postData() ?? null;
    }
    const call: ApiCall = this.redact({
      endpoint, url, status: response.status(), requestBody, responseBody, receivedAt,
      ...(this.currentStep ? { step: this.currentStep } : {}),
      ...(this.context.describe() ? { context: this.context.describe() } : {}),
    });
    this.calls.push(call);
    this.trace?.writeCall(call, safeFileLabel(endpoint), call.step ?? null, call.context ?? "");
    log(`api ${response.status()} ${safeFileLabel(endpoint)}`);
    if (!this.dir) return;
    this.seq += 1;
    const file = path.join(this.dir, `${String(this.seq).padStart(3, "0")}-${safeFileLabel(endpoint)}.json`);
    fs.writeFileSync(file, JSON.stringify(call, null, 2));
  }

  /** All recorded calls for one endpoint, oldest first. */
  callsFor(endpoint: string): ApiCall[] {
    return this.calls.filter((c) => c.endpoint === endpoint);
  }

  async screenshot(page: Page, label: string): Promise<void> {
    if (!this.dir) return;
    this.seq += 1;
    const file = path.join(this.dir, `${String(this.seq).padStart(3, "0")}-${label}.png`);
    await page.screenshot({ path: file, fullPage: true });
  }

  /** Dump a derived artifact (parsed movements, page text) next to the raw calls. */
  writeArtifact(name: string, data: unknown): void {
    if (!this.dir) return;
    fs.writeFileSync(path.join(this.dir, name), JSON.stringify(data, null, 2));
  }
}

/**
 * Turn a URL path segment into something safe to use as a filename.
 *
 * With no host filter the recorder sees every XHR, and some carry a long encoded blob as their last
 * path segment — long enough to blow past the filesystem's 255-byte name limit (`ENAMETOOLONG`,
 * hit on the first Lider run). Truncating alone would collide, so the tail is a hash of the
 * original. `call.endpoint` keeps the raw value; only the filename is rewritten.
 */
export function safeFileLabel(endpoint: string): string {
  const cleaned = endpoint.replace(/[^A-Za-z0-9._-]/g, "_") || "unknown";
  if (cleaned.length <= 60) return cleaned;
  const digest = crypto.createHash("sha1").update(endpoint).digest("hex").slice(0, 8);
  return `${cleaned.slice(0, 50)}-${digest}`;
}

export function runStampNow(): string {
  return new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
}
