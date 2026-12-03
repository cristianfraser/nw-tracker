/**
 * Read the bank's «N cuotas sin interés en todo» promotion page and send what it says as one
 * `card.promotions` (docs/santander-promos-calendar-plan.md §2).
 *
 *   npm run fetch:santander-promos -w nw-tracker-ingest              # every hourly run
 *   … -- --dry-run                                                   # read, then the server applies and rolls back
 *
 * A page with no promotion, or one whose last day has passed, is a clean read that sends
 * `promo: null` (nothing is stored). A bot wall or a promotion with no date the parser reads fails
 * the step, never retried; the atom declares that failure quiet (logged, no notification).
 */
import { cardPromotionsKind, type CardPromotionsApplyDetails, type CardPromotionsPayload } from "nw-tracker-contracts";
import { log } from "../log.js";
import { describeIngestFailure, ingestClient } from "../serverApi.js";
import { reportStepResult } from "../stepResult.js";
import { promoEnded, parsePromoPage } from "./parse.js";
import { readSantanderPromoPage, SANTANDER_PROMO_URL } from "./read.js";

const dryRun = process.argv.slice(2).includes("--dry-run");

/** The Chile day of an instant (`YYYY-MM-DD`). */
function chileDay(at: Date): string {
  return new Intl.DateTimeFormat("sv-SE", { timeZone: "America/Santiago" }).format(at);
}

async function main(): Promise<number> {
  const client = ingestClient();
  const readAt = new Date();
  const page = await readSantanderPromoPage();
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
      reportStepResult({ problems: [`CONFLICT: ${result.message ?? ""}`] });
      return 1;
    }
    reportStepResult({ inserted: !dryRun && d?.outcome === "inserted" ? 1 : 0 });
    return 0;
  } catch (err) {
    reportStepResult({ problems: [`FAILED: ${describeIngestFailure(err)}`] });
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
