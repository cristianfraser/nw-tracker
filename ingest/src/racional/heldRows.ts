import { INGEST_NOTICE_FACTS_MAX, INGEST_RUN_STEP_LINE_MAX, type BrokerMovementsApplyDetails } from "nw-tracker-contracts";

/**
 * The one notice for the Racional rows the server held for lack of an account, or none. Its facts are the rows
 * and never the reason, which may be a price provider's error of the day: closed by hand, it comes back only
 * when another row is held.
 */
export function heldRowsNotices(held: NonNullable<BrokerMovementsApplyDetails["held"]>): { subject: string; text: string; facts?: string[] }[] {
  if (held.length === 0) return [];
  // The rows of one «Retiro» wait on the same symbol: name each cause once.
  const causes = [...new Set(held.filter((h) => h.ticker != null).map((h) => h.reason))];
  const reasons = causes.length > 0 ? causes : [...new Set(held.map((h) => h.reason))];
  const text =
    `${held.length} Racional movement(s) not booked, the others were. ${reasons.join("; ")}. ` +
    "Create the position under Panel → Accounts, or the portfolio's caja as a peso cash account named «Caja portafolio Racional»: they book on the next Racional read.";
  const facts = [...new Set(held.map((h) => [h.occurred_on, h.kind, h.ticker].filter((p) => p != null).join(" ")))].sort();
  return [{ subject: "racional", text: text.slice(0, INGEST_RUN_STEP_LINE_MAX), ...(facts.length <= INGEST_NOTICE_FACTS_MAX ? { facts } : {}) }];
}
