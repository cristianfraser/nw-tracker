import type { Database as DatabaseType } from "better-sqlite3";
import { CURRENT_MARK_INPUT_SPECS, markInputTriggerSql, writeLogTriggerSql } from "../markInputTriggers.js";

const GAP_COLUMNS = ["account_id", "currency", "from_day", "to_day", "first_missing_month", "last_missing_month", "known_from"];
const EARLY_COLUMNS = ["account_id", "before_day", "first_evidence_day"];

/** Migration 597: the change triggers of `card_statement_gaps`, whose rows decide which of a card's days have a value, and of `account_early_history`. */
export function runStatementGaps597(dbi: DatabaseType): void {
  const spec = CURRENT_MARK_INPUT_SPECS.find((s) => s.table === "card_statement_gaps");
  if (!spec) throw new Error("migration 597: no mark trigger spec for card_statement_gaps");
  for (const sql of [
    ...markInputTriggerSql(spec),
    ...writeLogTriggerSql("card_statement_gaps", GAP_COLUMNS, spec.watch),
    ...writeLogTriggerSql("account_early_history", EARLY_COLUMNS, null),
  ]) {
    dbi.exec(sql);
  }
}
