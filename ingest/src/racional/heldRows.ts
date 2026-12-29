import { gapNotice, type KeyedNotice } from "../gapNotice.js";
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

/** A listed row that could not be booked: it does not decode, or its detail was not read. */
export type SetAsideRow = { occurred_on: string; title: string; reason: string };

/** The one notice for the rows whose day waits, or none: each row once, however many staged reads list it. */
export function setAsideNotices(rows: readonly SetAsideRow[]): KeyedNotice[] {
  const items = rows.map((r) => `${r.occurred_on} «${r.title}»`);
  const reasons = [...new Set(rows.map((r) => r.reason))].join("; ").slice(0, 200);
  return gapNotice(
    "racional",
    `${new Set(items).size} Racional movement(s) could not be read whole, so the new ones of the same days are not booked; every other day was. ` +
      `The next read opens them again (\`npm run fetch:racional\` does it now). Else one that only lacked its detail is recognised once on file: a buy, a sale or a dividend on its position; ` +
      `a «Retiro» as the bank's line of that day and amount, or as the portfolio sales and caja transfer of that day that add up to it. ` +
      `If nothing is missing, or Racional no longer lists it, close this notice: only another movement brings it back. ` +
      `Until a movement is read or on file, the cash held before Racional's first document cannot be judged. Why: ${reasons}. Movements:`,
    items
  );
}
