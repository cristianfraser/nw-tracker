import type { Database as DatabaseType } from "better-sqlite3";
import { writeLogTriggerSql } from "../markInputTriggers.js";

/** Migration 472: the write-log triggers of the new term-deposit tables. */
export function runTermDepositReceipts472(dbi: DatabaseType): void {
  const tables = {
    term_deposit_receipts: [
      "id", "bank", "deposit_number", "event", "currency", "principal_minor", "payout_minor", "start_on", "end_on",
      "renewable", "message_id", "created_at",
    ],
    term_deposit_movements: ["movement_id", "bank", "deposit_number", "part"],
  };
  for (const [table, columns] of Object.entries(tables)) {
    for (const sql of writeLogTriggerSql(table, columns, null)) dbi.exec(sql);
  }
}
