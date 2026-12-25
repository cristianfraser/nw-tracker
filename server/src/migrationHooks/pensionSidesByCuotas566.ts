import type { Database as DatabaseType } from "better-sqlite3";
import { writeLogTriggerSql } from "../markInputTriggers.js";

/** Migration 566: the write-log triggers of the rebuilt open transfers. */
export function runPensionSidesByCuotas566(dbi: DatabaseType): void {
  const columns = ["account_id", "direction", "occurred_on", "amount_minor", "currency", "cuotas", "created_at"];
  for (const sql of writeLogTriggerSql("pension_open_transfers", columns, null)) dbi.exec(sql);
}
