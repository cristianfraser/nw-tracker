import type { Database as DatabaseType } from "better-sqlite3";
import { writeLogTriggerSql } from "../markInputTriggers.js";

/** Migration 515: the write-log triggers of the rebuilt reads table and of the open transfers. */
export function runPensionAnyFund515(dbi: DatabaseType): void {
  const tables = {
    pension_account_reads: [
      "id", "provider", "account_id", "source_ref", "read_at", "received_at", "applied", "new_rows", "inserted", "pending", "problems_json",
    ],
    pension_open_transfers: ["account_id", "direction", "occurred_on", "amount_minor", "currency", "cuotas", "created_at"],
  };
  for (const [table, columns] of Object.entries(tables)) {
    for (const sql of writeLogTriggerSql(table, columns, null)) dbi.exec(sql);
  }
}
