import type { Database as DatabaseType } from "better-sqlite3";
import { writeLogTriggerSql } from "../markInputTriggers.js";

/** Migration 474: the write-log triggers of the loan cuota matcher and link tables. */
export function runLoanCuotaLinks474(dbi: DatabaseType): void {
  const tables = {
    loan_cuota_matchers: ["id", "loan_account_id", "paying_account_id", "pattern", "created_at"],
    loan_cuota_links: ["flow_id", "loan_account_id", "status", "link_source", "created_at"],
  };
  for (const [table, columns] of Object.entries(tables)) {
    for (const sql of writeLogTriggerSql(table, columns, null)) dbi.exec(sql);
  }
}
