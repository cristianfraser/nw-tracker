import type { Database as DatabaseType } from "better-sqlite3";
import { writeLogTriggerSql } from "../markInputTriggers.js";

/** Migration 606: the write triggers of `crypto_movement_kinds`, which its rebuild dropped. */
export function runCryptoCoinsReceived606(dbi: DatabaseType): void {
  for (const sql of writeLogTriggerSql("crypto_movement_kinds", ["movement_id", "kind"], null)) dbi.exec(sql);
}
