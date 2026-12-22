import type { Database as DatabaseType } from "better-sqlite3";
import { writeLogTriggerSql } from "../markInputTriggers.js";

/** Migration 469: the write-log triggers of the new `unemployment_fund_provisional_fees`. */
export function runUnemploymentFundProvisionalFees469(dbi: DatabaseType): void {
  for (const sql of writeLogTriggerSql("unemployment_fund_provisional_fees", ["movement_id", "read_id"], null)) dbi.exec(sql);
}
