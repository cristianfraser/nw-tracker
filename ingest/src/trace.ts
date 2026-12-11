/**
 * Step context and always-on traces for every browser scraper (docs/ingest-diagnostics-plan.md §3).
 *
 * - {@link StepContext}: a stack of frames (`card ·0001`, `currency USD`) held on the recorder and
 *   passed explicitly — never AsyncLocalStorage, which the session keep-alive timer would inherit.
 *   A throw inside `run` is stamped with the context at the throw, so the step boundary can append
 *   it to the error, the diagnostics and the step's problems.
 * - {@link TraceWriter}: every recorded call and each step's frame HTML, gzipped, under
 *   `cfraser/<site>-traces/<stamp>/`. The folder is built from the `cfraser/` root and any other
 *   path is refused; `cfraser/` is gitignored whole. Traces hold real bank data: never committed,
 *   never a fixture as they are, never in the second backup copy.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { resolveCfraserDir } from "./paths.js";
import { log } from "./log.js";

// ── step context ──────────────────────────────────────────────────────────────────────────────────

export type ContextFrame = Readonly<Record<string, string | number>>;

const CONTEXT_OF = Symbol.for("nw-tracker.stepContext");

export class StepContext {
  private readonly frames: ContextFrame[] = [];

  /** «card ·0001 › currency USD» — the frames' values in push order, `key value`. */
  describe(): string {
    return this.frames.map((f) => Object.entries(f).map(([k, v]) => `${k} ${v}`).join(" ")).join(" › ");
  }

  /** Run `fn` with `frame` pushed; a throw is stamped with the context at that point, then rethrown. */
  async run<T>(frame: ContextFrame, fn: () => Promise<T>): Promise<T> {
    this.frames.push(frame);
    try {
      return await fn();
    } catch (err) {
      if (err instanceof Error && !(CONTEXT_OF in err)) Object.defineProperty(err, CONTEXT_OF, { value: this.describe() });
      throw err;
    } finally {
      this.frames.pop();
    }
  }
}

/** The context an error was thrown in (stamped by {@link StepContext.run}), or ''. */
export function contextOfError(err: unknown): string {
  return err instanceof Error ? ((err as unknown as Record<symbol, string>)[CONTEXT_OF] ?? "") : "";
}

/** The error's message with its context appended once: «backend returned 16 [card ·0001 › currency USD]». */
export function withErrorContext(message: string, err: unknown): string {
  const context = contextOfError(err);
  return context && !message.includes(`[${context}]`) ? `${message} [${context}]` : message;
}

// ── redaction ─────────────────────────────────────────────────────────────────────────────────────

/** Bearer-token-shaped strings (a gateway has quoted the token in an error answer) and JWTs. */
export function maskTokens(text: string): string {
  return text
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{12,}/gi, "Bearer «token»")
    .replace(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g, "«token»")
    // A JSON value under a token-named key, whatever its shape (`"access_token": "…"`).
    .replace(/("(?:[A-Za-z_]*token|authorization|bearer|api[_-]?key|client[_-]?secret)"\s*:\s*)"[^"]*"/gi, '$1"«token»"');
}

/** A page's HTML without script contents and password-field values, tokens masked. */
export function sanitizeHtml(html: string): string {
  return maskTokens(
    html
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "<script>«dropped»</script>")
      .replace(/(<input\b[^>]*\btype\s*=\s*["']?password["']?[^>]*?)\bvalue\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, "$1value=\"«redacted»\"")
  );
}

// ── the network and console logs (docs/ingest-diagnostics-plan.md §5.2) ──────────────────────────

/** A path segment longer than this is cut: some carry an encoded blob or a token. */
const LONG_PATH_SEGMENT = 64;

/** A URL path as the logs keep it: long segments cut to a prefix and a hash of the whole, tokens masked. */
export function maskUrlPath(pathname: string): string {
  const segments = pathname.split("/").map((segment) =>
    segment.length > LONG_PATH_SEGMENT
      ? `${segment.slice(0, 24)}…${crypto.createHash("sha1").update(segment).digest("hex").slice(0, 8)}`
      : segment
  );
  return maskTokens(segments.join("/"));
}

export type NetworkEvent = "request" | "response" | "failed" | "navigated";

export type NetworkLine = {
  event: NetworkEvent;
  host: string;
  /** No query string, ever. A navigation keeps its `#route` (a single-page app's page), cut at its own `?`. */
  path: string;
  method?: string;
  resource_type?: string;
  status?: number;
  content_type?: string | null;
  failure?: string | null;
  frame?: "main" | "sub";
};

/**
 * One line of the network log, or null for a URL that is no http(s) request (`data:`, `blob:`,
 * `about:blank`). Never a header, a body or a query string.
 */
export function networkLine(event: NetworkEvent, url: string, fields: Omit<NetworkLine, "event" | "host" | "path"> = {}): NetworkLine | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  // Only a route fragment («#/public/login») is kept: any other fragment may carry a token.
  const hash = event === "navigated" ? (parsed.hash.split("?")[0] ?? "") : "";
  const route = hash.startsWith("#/") ? hash : "";
  return { event, host: parsed.host, path: maskUrlPath(parsed.pathname) + maskUrlPath(route), ...fields };
}

/** What happened to the requests of one endpoint (host + last path segment) during a run. */
export type EndpointTally = { requests: number; statuses: Record<string, number>; failed: number };

const NETWORK_LOG = "network.jsonl";
const CONSOLE_LOG = "console.jsonl";
/** A console message is cut to this many characters. */
export const CONSOLE_TEXT_MAX = 2000;

// ── the writer ────────────────────────────────────────────────────────────────────────────────────

/** Successful runs' traces are kept this long, failed runs' longer. */
export const TRACE_KEEP_DAYS = { ok: 7, failed: 60 } as const;
const FAILED_MARK = "FAILED";

/** Throws unless `target` is inside the personal-data root — the only place a trace may be written. */
export function assertInsideCfraser(target: string): string {
  const root = path.resolve(resolveCfraserDir());
  const resolved = path.resolve(target);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) {
    throw new Error(`trace path ${resolved} is outside ${root}: refusing to write`);
  }
  return resolved;
}

export function traceRoot(site: string): string {
  return assertInsideCfraser(path.join(resolveCfraserDir(), `${site}-traces`));
}

/** Structural slice of a Playwright page: what the trace reads, so tests need no browser. */
export type TracePage = {
  frames(): { url(): string; content(): Promise<string> }[];
  screenshot(opts: { path: string; fullPage: boolean; timeout: number }): Promise<unknown>;
};

/** A frame that does not hand over its HTML in this long is skipped (a hung frame must not hold a failing run). */
const FRAME_CONTENT_TIMEOUT_MS = 5_000;

function frameHtml(frame: { content(): Promise<string> }): Promise<string | null> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), FRAME_CONTENT_TIMEOUT_MS);
  });
  return Promise.race([frame.content().catch(() => null), timeout]).finally(() => clearTimeout(timer));
}

export class TraceWriter {
  private seq = 0;
  readonly dir: string;
  /** Data calls (xhr / fetch) seen this run, by `host/last path segment`. */
  private readonly endpoints = new Map<string, EndpointTally>();
  private readonly logFailed = new Set<string>();

  constructor(readonly site: string, stamp: string) {
    this.dir = assertInsideCfraser(path.join(traceRoot(site), stamp));
    fs.mkdirSync(this.dir, { recursive: true });
  }

  private put(name: string, text: string | Buffer): string {
    this.seq += 1;
    const file = path.join(this.dir, `${String(this.seq).padStart(4, "0")}-${name}`);
    fs.writeFileSync(file, zlib.gzipSync(text));
    return file;
  }

  /** Every recorded call, with the step and context it was made in (observation: never throws). */
  writeCall(call: unknown, label: string, step: string | null, context: string): void {
    try {
      this.put(`${label}.json.gz`, maskTokens(JSON.stringify({ step, context: context || null, call }, null, 1)));
    } catch (err) {
      log(`trace skipped (${err instanceof Error ? err.message.split("\n")[0] : String(err)})`);
    }
  }

  /**
   * Append one line to a log of the run. Appended as it happens, uncompressed, so a run that is
   * killed keeps what it logged; {@link finish} gzips the file. Observation: never throws.
   */
  private appendLine(file: string, line: object): void {
    try {
      fs.appendFileSync(path.join(this.dir, file), `${JSON.stringify(line)}\n`);
    } catch (err) {
      if (this.logFailed.has(file)) return;
      this.logFailed.add(file);
      log(`trace ${file} skipped (${err instanceof Error ? err.message.split("\n")[0] : String(err)})`);
    }
  }

  /** One request event of the session (`network.jsonl`), with the time and the step it happened in. */
  writeNetwork(line: NetworkLine, step: string | null): void {
    this.appendLine(NETWORK_LOG, { at: new Date().toISOString(), step, ...line });
    if (line.resource_type !== "xhr" && line.resource_type !== "fetch") return;
    const key = `${line.host}/${line.path.split("/").pop() ?? ""}`;
    const tally = this.endpoints.get(key) ?? { requests: 0, statuses: {}, failed: 0 };
    if (line.event === "request") tally.requests += 1;
    else if (line.event === "failed") tally.failed += 1;
    else if (line.event === "response") tally.statuses[String(line.status)] = (tally.statuses[String(line.status)] ?? 0) + 1;
    this.endpoints.set(key, tally);
  }

  /** One console error, warning or page error of the session (`console.jsonl`). */
  writeConsole(entry: { type: string; text: string; url?: string | null }, step: string | null): void {
    this.appendLine(CONSOLE_LOG, {
      at: new Date().toISOString(),
      step,
      type: entry.type,
      text: maskTokens(entry.text).slice(0, CONSOLE_TEXT_MAX),
      ...(entry.url ? { url: entry.url.split("?")[0] } : {}),
    });
  }

  /** What happened to the requests of each data endpoint so far. */
  endpointTallies(): Record<string, EndpointTally> {
    return Object.fromEntries([...this.endpoints.entries()].sort(([a], [b]) => a.localeCompare(b)));
  }

  /** Each frame's HTML at the end of a step (Santander's login is an iframe, its pages carry two bodies). */
  async writeStepEnd(page: TracePage, step: string, ok: boolean): Promise<void> {
    try {
      const frames = page.frames();
      for (const [i, frame] of frames.entries()) {
        const html = await frameHtml(frame);
        if (html != null) this.put(`${step}-${ok ? "end" : "FAILED"}-frame${i}.html.gz`, sanitizeHtml(html));
      }
      if (!ok) {
        this.seq += 1;
        await page.screenshot({ path: path.join(this.dir, `${String(this.seq).padStart(4, "0")}-${step}-FAILED.png`), fullPage: true, timeout: 10_000 });
      }
    } catch (err) {
      log(`trace of step ${step} skipped (${err instanceof Error ? err.message.split("\n")[0] : String(err)})`);
    }
  }

  /** The run's summary and, for a failed run, the mark that keeps the folder for the longer retention. */
  finish(summary: { ok: boolean } & Record<string, unknown>): void {
    for (const file of [NETWORK_LOG, CONSOLE_LOG]) {
      try {
        const plain = path.join(this.dir, file);
        if (!fs.existsSync(plain)) continue;
        fs.writeFileSync(`${plain}.gz`, zlib.gzipSync(fs.readFileSync(plain)));
        fs.rmSync(plain);
      } catch (err) {
        log(`trace ${file} left uncompressed (${err instanceof Error ? err.message.split("\n")[0] : String(err)})`);
      }
    }
    try {
      if (!summary.ok) fs.writeFileSync(path.join(this.dir, FAILED_MARK), "");
      fs.writeFileSync(
        path.join(this.dir, "summary.json"),
        JSON.stringify({ ...summary, endpoints: this.endpointTallies(), files: fs.readdirSync(this.dir).length }, null, 2)
      );
    } catch (err) {
      log(`trace summary skipped (${err instanceof Error ? err.message.split("\n")[0] : String(err)})`);
    }
  }
}

/** Remove trace folders past their retention (successful 7 days, failed 60). Returns the removed names. */
export function pruneTraces(site: string, now = Date.now()): string[] {
  const root = traceRoot(site);
  if (!fs.existsSync(root)) return [];
  const removed: string[] = [];
  for (const name of fs.readdirSync(root)) {
    const dir = path.join(root, name);
    try {
      const stat = fs.statSync(dir);
      if (!stat.isDirectory()) continue;
      // A run that never wrote its summary was killed: kept as long as a failed one.
      const failed = fs.existsSync(path.join(dir, FAILED_MARK)) || !fs.existsSync(path.join(dir, "summary.json"));
      const days = failed ? TRACE_KEEP_DAYS.failed : TRACE_KEEP_DAYS.ok;
      if (now - stat.mtimeMs > days * 86_400_000) {
        fs.rmSync(assertInsideCfraser(dir), { recursive: true, force: true });
        removed.push(name);
      }
    } catch (err) {
      log(`trace prune skipped ${name} (${err instanceof Error ? err.message.split("\n")[0] : String(err)})`);
    }
  }
  return removed;
}

/** A run's trace writer, older folders pruned first; null when traces are off or the folder cannot be made. */
export function openRunTrace(site: string, stamp: string): TraceWriter | null {
  if (!tracesEnabled()) return null;
  try {
    pruneTraces(site);
    return new TraceWriter(site, stamp);
  } catch (err) {
    log(`traces off (${err instanceof Error ? err.message.split("\n")[0] : String(err)})`);
    return null;
  }
}

/** Traces are on unless a test run or `NW_TRACES=0` turns them off. */
export function tracesEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.NW_TRACES === "0") return false;
  return !env.VITEST;
}
