import type { Database as DatabaseType } from "better-sqlite3";
import { CURRENT_MARK_INPUT_SPECS, markInputTriggerSql, writeLogTriggerSql } from "../markInputTriggers.js";

const COLUMNS = ["older_account_id", "newer_account_id", "newer_last4", "state"];

/** Migration 590: the change triggers of `card_replacements`, whose rows decide what the older card's days are worth. */
export function runCardReplacements590(dbi: DatabaseType): void {
  const spec = CURRENT_MARK_INPUT_SPECS.find((s) => s.table === "card_replacements");
  if (!spec) throw new Error("migration 590: no mark trigger spec for card_replacements");
  for (const sql of [...markInputTriggerSql(spec), ...writeLogTriggerSql("card_replacements", COLUMNS, spec.watch)]) dbi.exec(sql);
}
