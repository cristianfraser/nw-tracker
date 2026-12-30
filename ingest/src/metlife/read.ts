/**
 * The MetLife read: sign in, open the «Centro de pago», take the three answers the page's own API
 * gives it (credits, the cuota due, the cuota history — `./statement.ts`), and send them as one
 * `mortgage.lender_statement`. The reader listens to the page's responses; it never calls the API
 * itself with the session's token. The answers are kept before they are read (`./readings.ts`), and
 * the statement is built from the kept ones.
 *
 * The page lists the last six months of cuotas. The server says up to when they are on file
 * (`mortgage_history_on_file`): with nothing yet, or a longer gap, the page is asked for the rest
 * (`./history.ts`), from the day the credit was granted. `--whole-history` asks for all of it again.
 *
 * `--from-capture=<dir>` builds the same payload from a saved directory instead of logging in —
 * a supervised capture (`NNN-<endpoint>.json` files, the latest of each answer taken, and of the
 * history the latest per range of days) or a read's own `credits.json` / `pending.json` /
 * `history.json` / `history-<n>.json`. `--stored` sends every reading kept, oldest first.
 */
import fs from "node:fs";
import path from "node:path";
import type { BrowserContext, Page, Response } from "playwright-core";
import { mortgageLenderStatementKind, type IngestResult, type MortgageLenderStatementApplyDetails } from "nw-tracker-contracts";
import { firstPage, launchBrowser } from "../browser.js";
import { runStampNow } from "../capture.js";
import { saveClaveUnicaDiagnostics } from "../claveUnica/login.js";
import { SiteRun } from "../siteRun.js";
import { loadBankConfig } from "../config.js";
import { readKeychainSecret } from "../keychain.js";
import { log } from "../log.js";
import { clickPastOverlays, dismissOverlays } from "../overlays.js";
import { assertRunAllowed } from "../runGuard.js";
import { describeIngestFailure, ingestClient } from "../serverApi.js";
import { reportStepResult } from "../stepResult.js";
import { codeFromTerminal } from "./capture.js";
import { waitForMetlifeCode } from "./codeMail.js";
import { takeHistorySince } from "./history.js";
import { metlifeLoginLatch, signInWithMetlife } from "./login.js";
import { isWholeMetlifeReading, keepMetlifeAnswer, keptMetlifeReadings, metlifeReadingRef, newMetlifeReadingDir } from "./readings.js";
import {
  METLIFE_API_HOST,
  metlifeApiName,
  metlifeGrantedOn,
  metlifeReadAt,
  metlifeStatementPayload,
  type MetlifeApiCall,
  type MetlifeApiName,
  type MetlifeCalls,
} from "./statement.js";
import { gotoOnceMore } from "../navigation.js";

const BANK = "metlife" as const;
export const METLIFE_PAYMENT_PAGE_URL = "https://portaldeclientes.metlife.cl/PIP/centroDePago/centroDePago";
const POLL_MS = 500;
const API_NAMES: readonly MetlifeApiName[] = ["credits", "pending", "history"];

export type MetlifeReadOptions = {
  /** Build the payload from a saved directory instead of logging in. */
  fromCapture: string | null;
  /** Send every reading kept instead of logging in. */
  stored: boolean;
  /** The server applies the reading inside a transaction it rolls back, and reports. */
  dryRun: boolean;
  force: boolean;
  minIntervalMinutes: number;
  codeFromStdin: boolean;
  background: boolean;
  /** Take every cuota of the credit, whatever is on file. */
  wholeHistory: boolean;
};

/** What a session hears: the last answer of each, and every history answer in order. */
type Heard = { latest: Map<MetlifeApiName, MetlifeApiCall>; history: MetlifeApiCall[] };

/**
 * The three answers in a saved directory: every `*.json` holding a recorded call whose URL is one
 * of them; the last file (by name) of each kept, and of the history the last per range of days asked
 * for. A missing answer throws.
 */
export function loadMetlifeCaptureDir(dir: string): MetlifeCalls {
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new Error(`${dir} is not a directory`);
  const found: Partial<Record<MetlifeApiName, MetlifeApiCall>> = {};
  const history = new Map<string, MetlifeApiCall>();
  for (const name of fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort()) {
    let raw: unknown;
    try {
      raw = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
    } catch {
      continue; // not JSON
    }
    if (raw === null || typeof raw !== "object") continue;
    const call = raw as Partial<MetlifeApiCall>;
    if (typeof call.url !== "string" || typeof call.status !== "number") continue;
    const api = metlifeApiName(call.url);
    if (!api || call.status !== 200) continue;
    const answer: MetlifeApiCall = { url: call.url, status: call.status, requestBody: call.requestBody ?? null, responseBody: call.responseBody ?? null, receivedAt: String(call.receivedAt ?? "") };
    found[api] = answer;
    if (api === "history") history.set(JSON.stringify((answer.requestBody as { dateRange?: unknown } | null)?.dateRange ?? null), answer);
  }
  const { credits, pending } = found;
  if (!credits || !pending || history.size === 0) {
    throw new Error(`${dir}: no ${API_NAMES.filter((n) => !found[n]).join(", ")} answer (status 200) from ${METLIFE_API_HOST}`);
  }
  return { credits, pending, history: [...history.values()] };
}

async function recordResponse(response: Response, into: Heard): Promise<void> {
  const api = metlifeApiName(response.url());
  if (!api) return;
  if (response.request().method() === "OPTIONS") return;
  let responseBody: unknown = null;
  try {
    responseBody = await response.json();
  } catch {
    responseBody = null;
  }
  let requestBody: unknown = null;
  const posted = response.request().postData();
  if (posted) {
    try {
      // json-ok: recorded as observed; not JSON keeps the raw text
      requestBody = JSON.parse(posted) as unknown;
    } catch {
      requestBody = posted;
    }
  }
  const answer = { url: response.url(), status: response.status(), requestBody, responseBody, receivedAt: new Date().toISOString() };
  into.latest.set(api, answer);
  if (api === "history") into.history.push(answer);
  log(`MetLife: ${api} answered ${response.status()}`);
}

/** Sign in, open the payment page and wait for its three answers; the raw answers are saved. */
/** How long each page gets to give the answers it asks for. */
const STEP_ANSWER_WAIT_MS = 30_000;

/** From «Mis Pagos» to the mortgage's own page, which asks for `credits` and `history`. */
const PRODUCT_PAGE_STEPS: readonly { stage: string; label: string; patterns: readonly RegExp[] }[] = [
  { stage: "open-products", label: "MIS PRODUCTOS", patterns: [/^\s*mis productos\s*$/i] },
  // The product card («MUTUO HIPOTECARIO FLEXIBLE … Ver mi producto») renders after the page's own
  // answers; its link is «Ver mi producto».
  { stage: "open-mortgage", label: "the mortgage", patterns: [/^\s*ver mi producto\s*$/i, /ver mi producto/i, /mutuo hipotecario/i] },
  // The product page's tabs: «Mi Crédito» (credits) · «Mis Pagos» (history) · «Mis Documentos».
  { stage: "open-payment-history", label: "the payment history", patterns: [/^\s*mis pagos\s*$/i, /historial de pagos/i, /mis pagos realizados/i, /^\s*historial\s*$/i, /^\s*pagos\s*$/i] },
];

function haveAll(answers: Map<MetlifeApiName, MetlifeApiCall>, names: readonly MetlifeApiName[]): boolean {
  return names.every((n) => answers.get(n)?.status === 200);
}

/** Wait until every named answer has arrived with a 200, or the time is up; overlays are closed meanwhile. */
async function waitForAnswers(page: Page, answers: Map<MetlifeApiName, MetlifeApiCall>, names: readonly MetlifeApiName[], ms: number): Promise<void> {
  const deadline = Date.now() + ms;
  let lastSweep = 0;
  while (!haveAll(answers, names) && Date.now() < deadline) {
    if (Date.now() - lastSweep > 5_000) {
      await dismissOverlays(page, "MetLife", "metlife-read");
      lastSweep = Date.now();
    }
    await page.waitForTimeout(POLL_MS);
  }
}

/**
 * Click the first link, button, tab or text that fits the step AND lies inside the window, through
 * any overlay; false when none. The portal keeps copies of its menu off-screen (2026-11-11: the
 * first «Mis Productos» was outside the viewport and every click on it timed out).
 */
async function clickFirstVisible(page: Page, step: { label: string; patterns: readonly RegExp[] }): Promise<boolean> {
  const deadline = Date.now() + STEP_FIND_WAIT_MS;
  for (;;) {
    if (await tryClickOnce(page, step)) return true;
    if (Date.now() >= deadline) return false;
    await page.waitForTimeout(POLL_MS);
  }
}

/** How long a step looks for its target: the page renders its cards after its own answers. */
const STEP_FIND_WAIT_MS = 20_000;

async function tryClickOnce(page: Page, step: { label: string; patterns: readonly RegExp[] }): Promise<boolean> {
  const viewport = page.viewportSize() ?? (await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight })));
  for (const pattern of step.patterns) {
    for (const frame of page.frames()) {
      const candidates = [
        ...(["link", "button", "tab"] as const).map((role) => frame.getByRole(role, { name: pattern })),
        frame.getByText(pattern),
      ];
      for (const group of candidates) {
        const n = Math.min(await group.count().catch(() => 0), 20);
        for (let i = 0; i < n; i++) {
          const target = group.nth(i);
          if (!(await target.isVisible().catch(() => false))) continue;
          await target.scrollIntoViewIfNeeded({ timeout: 2_000 }).catch(() => undefined);
          const box = await target.boundingBox().catch(() => null);
          if (!box || box.width === 0 || box.height === 0) continue;
          const inside = box.x + box.width > 0 && box.y + box.height > 0 && box.x < viewport.width && box.y < viewport.height;
          if (!inside) continue;
          log(`MetLife: opening «${(await target.innerText().catch(() => step.label)).trim().slice(0, 40)}»`);
          await clickPastOverlays(page, target, "MetLife", "metlife-read");
          return true;
        }
      }
    }
  }
  return false;
}

/** The text of every link, button and tab, open shadow roots included. */
const CONTROL_TEXTS_SCRIPT = `(() => {
  const out = [];
  const walk = (root) => {
    for (const el of Array.from(root.querySelectorAll("*"))) {
      if (el.shadowRoot) walk(el.shadowRoot);
      if (!el.matches("a, button, [role=tab], [role=button], [role=link]")) continue;
      const t = (el.innerText || el.textContent || "").replace(/\\s+/g, " ").trim();
      if (t.length > 0 && t.length < 60) out.push(t);
    }
  };
  walk(document);
  return out;
})()`;

/** The visible links' and buttons' text, for the log when a step finds nothing. */
async function visibleControls(page: Page): Promise<string[]> {
  try {
    const all: string[] = [];
    for (const frame of page.frames()) {
      // A string, not a function: tsx wraps named functions in a `__name` helper the page lacks.
      const texts = await frame
        .evaluate<string[]>(CONTROL_TEXTS_SCRIPT)
        .catch(() => [] as string[]);
      all.push(...texts);
    }
    return all;
  } catch {
    return [];
  }
}

async function readLive(opts: MetlifeReadOptions, stamp: string): Promise<{ dir: string; run: SiteRun }> {
  const config = loadBankConfig(BANK);
  metlifeLoginLatch.assertNotLatched(config.keychain_service, config.loginAccount, opts.force);
  const clave = readKeychainSecret(config.keychain_service, config.loginAccount);
  // Before the sign-in: a server that does not answer costs none.
  const paidThrough = opts.wholeHistory ? null : (await ingestClient().mortgageHistoryOnFile({ lender: BANK })).paid_through;
  log(`MetLife: ${paidThrough ? `cuotas on file up to ${paidThrough}` : "the whole history of cuotas is to be taken"}`);
  assertRunAllowed(BANK, opts.minIntervalMinutes, opts.force);
  // The always-on trace of this read (docs/ingest-diagnostics-plan.md §5.4); a failure names its folder.
  const run = new SiteRun(BANK, stamp, [clave]);
  try {
    const dir = newMetlifeReadingDir(stamp);
    await readAnswers(opts, run, config.rut, clave, paidThrough, dir);
    log(`MetLife: answers saved under ${dir}`);
    return { dir, run };
  } catch (err) {
    await run.failOpenStage(err);
    run.finish(false, err);
    throw run.describe(err);
  }
}

async function readAnswers(opts: MetlifeReadOptions, run: SiteRun, rut: string, clave: string, paidThrough: string | null, dir: string): Promise<void> {
  const heard: Heard = { latest: new Map(), history: [] };
  const answers = heard.latest;
  const context: BrowserContext = await launchBrowser({ bank: BANK, headless: false, background: opts.background });
  run.attachContext(context);
  try {
    context.on("response", (response) => {
      void recordResponse(response, heard).catch((err: unknown) => log(`MetLife: an answer could not be read (${err instanceof Error ? err.message : String(err)})`));
    });
    let page: Page = await firstPage(context);
    run.attach(page);
    run.begin("login");
    page = await signInWithMetlife(page, {
      rut,
      clave,
      label: "MetLife",
      code: async (requestedAt) => {
        const code = opts.codeFromStdin ? await codeFromTerminal() : await waitForMetlifeCode({ requestedAt });
        run.addSecret(code);
        log("MetLife: code mail received");
        return code;
      },
    });
    run.attach(page);
    await run.end(page, "login", true);
    // The answers come from two pages (2026-11-11): «Mis Pagos» (centroDePago) asks for `pending`;
    // the mortgage's own page under «MIS PRODUCTOS» asks for `credits` and `history`. Every answer
    // of the session counts (the latest 200 per call); each step waits for what is still missing.
    run.begin("payment-page");
    await dismissOverlays(page, "MetLife", "metlife-read");
    await gotoOnceMore(page, "MetLife payments", METLIFE_PAYMENT_PAGE_URL, { waitUntil: "domcontentloaded", timeout: 60_000 });
    await waitForAnswers(page, answers, ["pending"], STEP_ANSWER_WAIT_MS);
    const pendingOk = haveAll(answers, ["pending"]);
    await run.end(page, "payment-page", pendingOk, pendingOk ? "" : "the page gave no pending answer");
    if (!haveAll(answers, API_NAMES)) {
      for (const step of PRODUCT_PAGE_STEPS) {
        if (haveAll(answers, API_NAMES)) break;
        run.begin(step.stage);
        const clicked = await clickFirstVisible(page, step);
        if (!clicked) {
          log(`MetLife: no «${step.label}» on the page — its links and buttons: ${(await visibleControls(page)).join(" | ").slice(0, 600)}`);
          await run.end(page, step.stage, false, `no «${step.label}» on the page`);
          continue;
        }
        await waitForAnswers(page, answers, API_NAMES, STEP_ANSWER_WAIT_MS);
        await run.end(page, step.stage, true, `answers: ${API_NAMES.filter((n) => answers.get(n)?.status === 200).join(", ") || "none"}`);
      }
    }
    run.begin("answers");
    if (!haveAll(answers, API_NAMES)) {
      const state = API_NAMES.map((n) => `${n} ${answers.get(n)?.status ?? "none"}`).join(", ");
      throw new Error(`MetLife: the portal did not give all three answers (${state}); controls on the last page: ${(await visibleControls(page)).join(" | ").slice(0, 400)} (${await saveClaveUnicaDiagnostics(page, "metlife-read")})`);
    }
    await run.end(page, "answers", true);
    const taken = (name: MetlifeApiName): MetlifeApiCall => {
      const call = answers.get(name);
      if (!call) throw new Error(`MetLife: no ${name} answer after the read`);
      return call;
    };
    const [credits, pending, listed] = [taken("credits"), taken("pending"), taken("history")];
    keepMetlifeAnswer(dir, "credits", credits);
    keepMetlifeAnswer(dir, "pending", pending);
    keepMetlifeAnswer(dir, "history", listed);
    run.begin("older-cuotas");
    const since = paidThrough ?? metlifeGrantedOn(credits);
    if (since == null) throw new Error("MetLife: the credits answer does not say when the credit was granted, so its whole history cannot be asked for");
    const [, ...older] = await takeHistorySince(page, heard.history, listed, since);
    older.forEach((call, i) => keepMetlifeAnswer(dir, `history-${i + 2}`, call));
    await run.end(page, "older-cuotas", true, `${older.length} older range(s) taken`);
  } catch (err) {
    // Before the window closes, so the failed stage keeps its page.
    await run.failOpenStage(err);
    throw err;
  } finally {
    await context.close().catch(() => undefined);
  }
}

/** What the server did with a reading, as run-log lines; plus the counts the runner reads. */
export function describeLenderStatementResult(result: IngestResult): { lines: string[]; written: number; quoteStored: boolean } {
  const lines = [`server: ${result.status}${result.dry_run ? " (dry run)" : ""}${result.message ? ` — ${result.message}` : ""}`];
  for (const c of result.conflicts ?? []) lines.push(`  conflict ${c.at}: ${c.message}`);
  const details = (result.details ?? {}) as Partial<MortgageLenderStatementApplyDetails>;
  if (details.fill_stopped) lines.push(`  kept, the ledger cannot take all of it yet: ${details.fill_stopped}`);
  if (details.waiting_for_loan) lines.push(`  kept until its loan is on file: ${details.waiting_for_loan}`);
  const quote = details.quote ?? null;
  lines.push(
    quote
      ? `  quote: cuota ${quote.cuota} due ${quote.due_on} — ${quote.stored ? "stored" : `unchanged since ${quote.first_seen_at}`}`
      : "  quote: none"
  );
  const paid = details.paid ?? [];
  for (const p of paid) lines.push(`  cuota ${p.cuota}: ${p.outcome}${p.detail ? ` — ${p.detail}` : ""}`);
  const written = paid.filter((p) => p.outcome === "written").length;
  const waiting = paid.filter((p) => p.outcome === "waiting").length;
  lines.push(`  paid cuotas: ${written} written, ${paid.filter((p) => p.outcome === "matches").length} matching, ${waiting} waiting`);
  const balance = details.balance;
  if (balance) {
    lines.push(
      `  balance: lender ${balance.lender_balance_uf} UF, ledger ${balance.ledger_balance_uf} UF after ${balance.ledger_cuota} (${balance.ledger_on}) — ` +
        (balance.status === "ok" ? "agrees" : `differs by ${balance.diff_uf} UF, read ${balance.streak} in a row${balance.notified ? ", notified" : ""}`)
    );
  }
  return { lines, written, quoteStored: quote?.stored === true };
}

export async function runMetlifeRead(opts: MetlifeReadOptions): Promise<number> {
  if (opts.stored) return sendStored(opts);
  const { dir, run } = opts.fromCapture ? { dir: path.resolve(opts.fromCapture), run: null } : await readLive(opts, runStampNow());
  try {
    const code = await sendReading(opts, dir, run);
    run?.finish(code === 0);
    return code;
  } catch (err) {
    run?.finish(false, err);
    throw run ? run.describe(err) : err;
  }
}

async function sendStored(opts: MetlifeReadOptions): Promise<number> {
  const dirs = keptMetlifeReadings().filter((dir) => {
    const whole = isWholeMetlifeReading(dir);
    if (!whole) log(`MetLife: ${path.basename(dir)} is left out: the read ended before it had every answer`);
    return whole;
  });
  if (dirs.length === 0) {
    log("MetLife: no reading is kept");
    reportStepResult({ nothing_to_do: "no reading is kept" });
    return 0;
  }
  let code = 0;
  for (const dir of dirs) code = Math.max(code, await sendReading(opts, dir, null));
  return code;
}

/** What a reading's folder is sent as. */
export function metlifeReadingEnvelope(dir: string) {
  const calls = loadMetlifeCaptureDir(dir);
  const payload = metlifeStatementPayload(calls, metlifeReadAt(calls));
  return { payload, source: { channel: "web_session" as const, ref: metlifeReadingRef(dir), label: `MetLife portal read ${payload.read_at}` } };
}

async function sendReading(opts: MetlifeReadOptions, dir: string, run: SiteRun | null): Promise<number> {
  run?.begin("send");
  const { payload, source } = metlifeReadingEnvelope(dir);
  log(
    `MetLife: credit balance ${payload.credit.balance_uf} UF; ${payload.pending.length} cuota(s) due` +
      `${payload.pending.map((p) => ` (cuota ${p.cuota} on ${p.due_on}: min ${p.min_uf} / max ${p.max_uf} UF)`).join("")}; ` +
      `${payload.history.length} history row(s), ${payload.history.filter((h) => h.status === "paid").length} paid`
  );
  let result: IngestResult;
  try {
    result = await ingestClient().send(mortgageLenderStatementKind, payload, source, { dryRun: opts.dryRun });
  } catch (err) {
    log(`MetLife: not sent — ${describeIngestFailure(err)}`);
    await run?.end(null, "send", false, `not sent: ${describeIngestFailure(err)}`);
    return 1;
  }
  const { lines, written, quoteStored } = describeLenderStatementResult(result);
  for (const line of lines) log(line);
  if (!result.dry_run) reportStepResult({ inserted: written, staged: quoteStored ? 1 : 0 });
  await run?.end(null, "send", result.status !== "conflict", `server: ${result.status}`);
  return result.status === "conflict" ? 1 : 0;
}
