import type { Database as DatabaseType } from "better-sqlite3";
import { writeLogTriggerSql } from "../markInputTriggers.js";

/** Migration 612: the change triggers of the learned additional plastics, which decide the category of card lines. */
export function runAdditionalCardPlastics612(dbi: DatabaseType): void {
  for (const sql of writeLogTriggerSql("additional_card_plastics", ["last4"], null)) dbi.exec(sql);
}
