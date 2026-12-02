import type { Database as DatabaseType } from "better-sqlite3";
import { writeLogTriggerSql } from "../markInputTriggers.js";

/** Migration 410: the new `buda_wallet_movement_kinds` table's write-log triggers. */
export function runBudaWalletKinds410(dbi: DatabaseType): void {
  for (const sql of writeLogTriggerSql("buda_wallet_movement_kinds", ["movement_id", "kind"], null)) dbi.exec(sql);
}
