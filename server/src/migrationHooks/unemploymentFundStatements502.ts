import type { Database as DatabaseType } from "better-sqlite3";
import { writeLogTriggerSql } from "../markInputTriggers.js";

const TABLES: Record<string, readonly string[]> = {
  unemployment_fund_statements: [
    "id", "account_id", "opened_on", "closed_on", "issued_on", "currency", "opening_minor", "closing_minor",
    "contributions_minor", "contributions_derived", "withdrawals_minor",
  ],
  unemployment_fund_statement_months: ["statement_id", "pay_month", "amount_minor"],
  unemployment_fund_statement_movements: ["movement_id", "part"],
};

/** Migration 502: the write-log triggers of the unemployment fund's statement tables. */
export function runUnemploymentFundStatements502(dbi: DatabaseType): void {
  for (const [table, columns] of Object.entries(TABLES)) for (const sql of writeLogTriggerSql(table, columns, null)) dbi.exec(sql);
}
