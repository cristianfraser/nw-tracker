/**
 * Read the bank's «N cuotas sin interés en todo» promotion page and send what it says as one
 * `card.promotions` (docs/history/santander-promos-calendar-plan.md §2).
 *
 *   npm run fetch:santander-promos -w nw-tracker-ingest              # the hourly poll, when the server asks (once a day)
 *   … -- --dry-run                                                   # read, then the server applies and rolls back
 *
 * A page with no promotion, or one whose last day has passed, is a clean read that sends
 * `promo: null` (nothing is stored). A bot wall or a promotion with no date the parser reads fails
 * the step, never retried; the atom declares that failure quiet (logged, no notification).
 */
import path from "node:path";
import { cardPromotionsKind, type CardPromotionsApplyDetails, type CardPromotionsPayload } from "nw-tracker-contracts";
import { runStampNow } from "../capture.js";
import { log } from "../log.js";
import { resolveCfraserDir } from "../paths.js";
import { describeIngestFailure, ingestClient } from "../serverApi.js";
import { reportStepResult } from "../stepResult.js";
import { openRunTrace, type TraceWriter } from "../trace.js";
import { promoEnded, parsePromoPage } from "./parse.js";
import { readSantanderPromoPage, SANTANDER_PROMO_URL } from "./read.js";

// A run killed mid-wait (a launch or page load past the step's limit) must end: Playwright's own
// SIGTERM handler closes the browser but left the process alive on 2026-10-17 (as `afc/fetchMain.ts`).
process.on("SIGTERM", () => process.exit(143));

const dryRun = process.argv.slice(2).includes("--dry-run");

/** The Chile day of an instant (`YYYY-MM-DD`). */
function chileDay(at: Date): string {
  return new Intl.DateTimeFormat("sv-SE", { timeZone: "America/Santiago" }).format(at);
}

/** Where a failed run's files are, for the failure message that reaches the step report. */
function traceNote(trace: TraceWriter | null): string {
  return trace ? ` (trace: ${path.relative(resolveCfraserDir(), trace.dir)})` : "";
}

/** The run under its always-on trace (docs/ingest-diagnostics-plan.md §5.4), closed once on every way out. */
async function main(): Promise<number> {
  const stamp = runStampNow();
  const trace = openRunTrace("santander-promos", stamp);
  try {
    const code = await run(trace);
    trace?.finish({ ok: code === 0, stamp, exit: code });
    return code;
  } catch (err) {
    trace?.finish({ ok: false, stamp, error: err instanceof Error ? err.message : String(err) });
    if (err instanceof Error) err.message += traceNote(trace);
    throw err;
  }
}

async function run(trace: TraceWriter | null): Promise<number> {
  const client = ingestClient();
  const readAt = new Date();
  const page = await readSantanderPromoPage(trace);
  const readDay = chileDay(readAt);
  let promo = page.html == null ? null : parsePromoPage(page.html, readDay);
  if (page.html == null) log("the promotion page is gone or sends the visitor elsewhere: no promotion");
  if (promo && promoEnded(promo, readDay)) {
    log(`the page still names «${promo.title}», valid until ${promo.valid_until}: ended, no promotion`);
    promo = null;
  }
  log(promo ? `promotion: ${promo.title}, ${promo.valid_from ?? "?"} → ${promo.valid_until} («${promo.raw_text}»)` : "no promotion on the page");

  const payload: CardPromotionsPayload = { issuer: "santander", read_at: readAt.toISOString(), source_url: SANTANDER_PROMO_URL, promo };
  try {
    const result = await client.send(cardPromotionsKind, payload, { channel: "api", ref: `santander-promos|${payload.read_at}` }, { dryRun });
    const d = result.details as CardPromotionsApplyDetails | undefined;
    log(`server: ${result.status}${dryRun ? " (dry run: rolled back)" : ""}; ${d?.outcome ?? "?"}`);
    if (result.status === "conflict") {
      reportStepResult({ problems: [`CONFLICT: ${result.message ?? ""}${traceNote(trace)}`] });
      return 1;
    }
    reportStepResult({ inserted: !dryRun && d?.outcome === "inserted" ? 1 : 0 });
    return 0;
  } catch (err) {
    reportStepResult({ problems: [`FAILED: ${describeIngestFailure(err)}${traceNote(trace)}`] });
    log(`FAILED: ${describeIngestFailure(err)}`);
    return 1;
  }
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    reportStepResult({ problems: [message.slice(0, 500)] });
    log(`FAILED: ${message}`);
    process.exitCode = 1;
  });
