import type { Database as DatabaseType } from "better-sqlite3";
import { CURRENT_MARK_INPUT_SPECS, markInputTriggerSql, writeLogTriggerSql } from "../markInputTriggers.js";

const COLUMNS = { card_closed_marks: ["account_id", "closed_on", "contradicted_on"], card_paid_in_full: ["account_id", "currency", "paid_on"] };

/** Migration 605: the change triggers of the two tables whose rows decide from which day a card owes nothing. */
export function runCardClosings605(dbi: DatabaseType): void {
  for (const [table, columns] of Object.entries(COLUMNS)) {
    const spec = CURRENT_MARK_INPUT_SPECS.find((s) => s.table === table);
    if (!spec) throw new Error(`migration 605: no mark trigger spec for ${table}`);
    for (const sql of [...markInputTriggerSql(spec), ...writeLogTriggerSql(table, columns, spec.watch)]) dbi.exec(sql);
  }
}
