import type { Database as DatabaseType } from "better-sqlite3";
import { writeLogTriggerSql } from "../markInputTriggers.js";

const COLUMNS = [
  "account_id", "opened_on", "closed_on", "issued_on", "currency", "opening_minor", "closing_minor",
  "contributions_minor", "contributions_derived", "withdrawals_minor",
];

/** Migration 502: the write-log triggers of `unemployment_fund_statements`, which an account's row shows. */
export function runUnemploymentFundStatements502(dbi: DatabaseType): void {
  for (const sql of writeLogTriggerSql("unemployment_fund_statements", COLUMNS, null)) dbi.exec(sql);
}
