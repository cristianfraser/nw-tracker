import type { Database as DatabaseType } from "better-sqlite3";
import { writeLogTriggerSql } from "../markInputTriggers.js";

/** Migration 582: the write-log triggers of the new `flow_cash_withdrawals`. */
export function runCashWithdrawals582(dbi: DatabaseType): void {
  for (const sql of writeLogTriggerSql("flow_cash_withdrawals", ["flow_id"], null)) dbi.exec(sql);
}
