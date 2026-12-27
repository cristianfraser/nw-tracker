import type { Database as DatabaseType } from "better-sqlite3";
import { writeLogTriggerSql } from "../markInputTriggers.js";

/** Migration 588: the write-log triggers of the rebuilt `term_deposit_movements` and of `term_deposit_differences`. */
export function runTermDepositRenewals588(dbi: DatabaseType): void {
  const tables = {
    term_deposit_movements: ["movement_id", "bank", "deposit_number", "part", "renewed_on"],
    term_deposit_differences: ["transfer_movement_id", "row_movement_id"],
  };
  for (const [table, columns] of Object.entries(tables)) {
    for (const sql of writeLogTriggerSql(table, columns, null)) dbi.exec(sql);
  }
}
