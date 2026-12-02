import type { Database as DatabaseType } from "better-sqlite3";
import { writeLogUpdateTriggerSql397 } from "../markInputTriggers.js";

const TABLE = "cc_installment_purchases";
const COLUMN = "matched_baseline_purchase_id";

/**
 * Migration 407 hook: drops `cc_installment_purchases.matched_baseline_purchase_id`. Its write-log
 * UPDATE trigger names the column, which blocks the drop, so every trigger of the table is dropped,
 * the column goes, and the triggers are re-created in their original order, the write-log one over
 * the remaining columns. The column must be held by no row. Pure: no `db` import.
 */
export function runDropMatchedBaseline407(dbi: DatabaseType): void {
  const columns = (dbi.prepare(`SELECT name FROM pragma_table_info(?)`).all(TABLE) as { name: string }[]).map((c) => c.name);
  if (!columns.includes(COLUMN)) throw new Error(`migration 407: ${TABLE}.${COLUMN} is not there`);
  const held = (dbi.prepare(`SELECT COUNT(*) AS n FROM ${TABLE} WHERE ${COLUMN} IS NOT NULL`).get() as { n: number }).n;
  if (held > 0) throw new Error(`migration 407: ${held} ${TABLE} row(s) hold ${COLUMN}; nothing was dropped`);

  const triggers = dbi
    .prepare(`SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ? ORDER BY rowid`)
    .all(TABLE) as { name: string; sql: string }[];
  for (const t of triggers) dbi.exec(`DROP TRIGGER "${t.name}"`);
  dbi.exec(`ALTER TABLE ${TABLE} DROP COLUMN ${COLUMN}`);
  const writeLog = `write_log_${TABLE}_au`;
  if (!triggers.some((t) => t.name === writeLog)) throw new Error(`migration 407: trigger ${writeLog} is not installed on ${TABLE}`);
  for (const t of triggers) dbi.exec(t.name === writeLog ? writeLogUpdateTriggerSql397(dbi, TABLE) : t.sql);
}
