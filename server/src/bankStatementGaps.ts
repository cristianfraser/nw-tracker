/**
 * The statement months a bank's accounts miss, for a feeder that can download them from the bank's
 * site (`bank_statement_gaps`): the months of the open history gaps (`bankHistoryGaps.ts`), by the
 * account number the bank prints. An account whose number no statement stated is left out: the site
 * names accounts by it.
 */
import { addCalendarMonths, type BankStatementGapsRequest, type BankStatementGapsResult } from "nw-tracker-contracts";
import type { Database } from "better-sqlite3";
import { openBankHistoryGaps } from "./bankHistoryGaps.js";
import { db } from "./db.js";

export function bankStatementGaps({ issuer }: BankStatementGapsRequest, dbHandle: Database = db): BankStatementGapsResult {
  const numbered = dbHandle
    .prepare(`SELECT account_id, number, currency FROM bank_account_numbers WHERE issuer = ? ORDER BY account_id`)
    .all(issuer) as { account_id: number; number: string; currency: string }[];
  const accounts = numbered.flatMap(({ account_id, number, currency }) => {
    const months: string[] = [];
    for (const gap of openBankHistoryGaps(account_id, dbHandle)) {
      for (let m = gap.first_missing_month; m <= gap.last_missing_month; m = addCalendarMonths(m, 1)) months.push(m);
    }
    return months.length > 0 ? [{ number, currency, months }] : [];
  });
  return { accounts };
}
