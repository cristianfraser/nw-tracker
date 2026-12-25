/**
 * Which bank rows are the unemployment fund's: the ones whose printed RUT (`bank_row_counterparts`,
 * `bankCounterpart.ts`) is one of the companies that have run it. The one reader of
 * `unemployment_fund_bank_identities`; a leaf, so the mirror pairs and the claim share it.
 */
import { db } from "./db.js";

const FUND_ROWS_SQL = `SELECT c.movement_id FROM bank_row_counterparts c JOIN unemployment_fund_bank_identities i ON i.rut = c.rut`;

/** The movements, single-leg or already a transfer, that a bank lists as the fund's. */
export function unemploymentFundBankRowIds(): Set<number> {
  return new Set(db.prepare(FUND_ROWS_SQL).pluck().all() as number[]);
}
