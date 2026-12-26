import { db } from "./db.js";
import { isCorpusPdfSourceKind } from "./ccStatementSourceKind.js";

export type CcStatementMissingPeriodRow = {
  account_id: number;
  account_name: string;
  source_pdf: string;
};

/**
 * Statements of the PDF corpus with no billing period. Whether each PDF is where its row says is
 * the next check's (`assertAllCcStatementPdfsResolvable`), not this list's.
 */
export function listCcStatementsMissingPeriodTo(): CcStatementMissingPeriodRow[] {
  const rows = db
    .prepare(
      `SELECT DISTINCT s.account_id, a.name AS account_name, s.source_pdf, s.source_kind
       FROM cc_statements s
       JOIN accounts a ON a.id = s.account_id
       WHERE TRIM(COALESCE(s.period_to, '')) = ''
       ORDER BY s.source_pdf`
    )
    .all() as (CcStatementMissingPeriodRow & { source_kind: string })[];
  return rows
    .filter((r) => isCorpusPdfSourceKind(r.source_kind))
    .map((r) => ({ account_id: r.account_id, account_name: r.account_name, source_pdf: r.source_pdf }));
}

/** Fail before document-coverage UI when imported PDFs lack billing-period metadata. */
export function assertCcStatementsHavePeriodTo(): void {
  const rows = listCcStatementsMissingPeriodTo();
  if (rows.length === 0) return;
  const sample = rows
    .slice(0, 8)
    .map((r) => `${r.account_name}: ${r.source_pdf}`)
    .join("; ");
  const more = rows.length > 8 ? ` (+${rows.length - 8} more)` : "";
  throw new Error(
    `CC statements missing period_to (${rows.length} PDFs). ` +
      `Re-run npm run parse:cc-pdfs -w nw-tracker-ingest and re-import affected accounts. ${sample}${more}`
  );
}
