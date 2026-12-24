import { normalizeTransactionDateIso } from "../ccInstallmentPayBy.js";
import { db } from "../db.js";

/**
 * The first day the account's statements on file reach back to; null when it has none, or when one
 * of their days does not read (the bound is then unknown, and nothing of the card is judged).
 */
export function statementsCoverFrom(accountId: number): string | null {
  const periods = db
    .prepare(`SELECT DISTINCT period_from AS day FROM cc_statements WHERE account_id = ? AND period_from IS NOT NULL`)
    .all(accountId) as { day: string }[];
  const lines = db
    .prepare(
      `SELECT DISTINCT COALESCE(l.transaction_date, l.posting_date) AS day FROM cc_statement_lines l JOIN cc_statements s ON s.id = l.statement_id
       WHERE s.account_id = ? AND COALESCE(l.transaction_date, l.posting_date) IS NOT NULL`
    )
    .all(accountId) as { day: string }[];
  const days = [...periods, ...lines].map((r) => normalizeTransactionDateIso(r.day));
  if (days.length === 0 || days.some((d) => d == null)) return null;
  return (days as string[]).reduce((x, y) => (x < y ? x : y));
}
