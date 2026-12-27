/**
 * The standing notice of the dividends Fintual's documents print that the ledger has no record of
 * and that are too old to expect one (the server's `history_gap`): one per broker, ended by the run
 * of the step that finds none. Closed by hand, it comes back only when another dividend joins the
 * list. Recent ones are conflicts and fail the step instead.
 */
import { INGEST_NOTICE_FACTS_MAX, INGEST_RUN_STEP_LINE_MAX, ingestNoticeSubject, type StatementDividend } from "nw-tracker-contracts";

export const DIVIDEND_GAP_SUBJECT = ingestNoticeSubject("fintual");

/** One notice, or none. A dividend both the monthly statement and a certificate print counts once. */
export function dividendGapNotices(gaps: readonly StatementDividend[]): { subject: string; text: string; facts?: string[] }[] {
  const unique = new Map(gaps.map((d) => [`${d.date} ${d.symbol} ${d.net.toFixed(2)}`, d]));
  if (unique.size === 0) return [];
  const listed = [...unique.keys()].sort();
  const head =
    `${unique.size} old Fintual dividend(s) printed by a statement or certificate have no record in the ledger, so they are in no balance, ` +
    `income or tax figure. Nothing was written for them. They are booked if the dividend mail or the certificado de transacciones turns up.`;
  // As many as fit, the rest counted.
  const reserve = "; and 9999 more.".length;
  let list = "";
  let shown = 0;
  for (const item of listed) {
    const next = list === "" ? item : `${list}; ${item}`;
    if (head.length + 2 + next.length + reserve > INGEST_RUN_STEP_LINE_MAX) break;
    list = next;
    shown += 1;
  }
  const rest = listed.length - shown;
  return [{ subject: DIVIDEND_GAP_SUBJECT, text: `${head} ${list}${rest > 0 ? `; and ${rest} more` : ""}.`, ...(listed.length <= INGEST_NOTICE_FACTS_MAX ? { facts: listed } : {}) }];
}
