/**
 * The standing notice of the dividends Fintual's documents print that the ledger has no record of
 * and that are too old to expect one (the server's `history_gap`): one per broker, ended by the run
 * of the step that finds none. Closed by hand, it comes back only when another dividend joins the
 * list. Recent ones are conflicts and fail the step instead.
 */
import { ingestNoticeSubject, type StatementDividend } from "nw-tracker-contracts";
import { gapNotice, type KeyedNotice } from "../gapNotice.js";

export const DIVIDEND_GAP_SUBJECT = ingestNoticeSubject("fintual");

/** One notice, or none. A dividend both the monthly statement and a certificate print counts once. */
export function dividendGapNotices(gaps: readonly StatementDividend[]): KeyedNotice[] {
  const unique = new Map(gaps.map((d) => [`${d.date} ${d.symbol} ${d.net.toFixed(2)}`, d]));
  if (unique.size === 0) return [];
  return gapNotice(
    DIVIDEND_GAP_SUBJECT,
    `${unique.size} old Fintual dividend(s) printed by a statement or certificate have no record in the ledger, so they are in no balance, ` +
      `income or tax figure. Nothing was written for them. They are booked if the dividend mail or the certificado de transacciones turns up.`,
    [...unique.keys()]
  );
}
