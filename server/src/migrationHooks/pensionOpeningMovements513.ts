import type { Database as DatabaseType } from "better-sqlite3";
import { writeLogTriggerSql } from "../markInputTriggers.js";

/** Migration 513: the write-log triggers of `pension_opening_movements`. */
export function runPensionOpeningMovements513(dbi: DatabaseType): void {
  for (const sql of writeLogTriggerSql("pension_opening_movements", ["account_id", "movement_id"], null)) dbi.exec(sql);
}
