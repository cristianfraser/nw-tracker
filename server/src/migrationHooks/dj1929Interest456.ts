import type { Database as DatabaseType } from "better-sqlite3";
import { writeLogTriggerSql } from "../markInputTriggers.js";

/**
 * Migration 456: write-log triggers for the new `dj1929_interest_payers` and for the rebuilt
 * `broker_dj1929_rows` (dropping the old table took migration 455's triggers with it).
 */
export function runDj1929Interest456(dbi: DatabaseType): void {
  for (const table of ["dj1929_interest_payers", "broker_dj1929_rows"]) {
    const columns = (dbi.prepare(`SELECT name FROM pragma_table_info('${table}')`).all() as { name: string }[]).map((c) => c.name);
    if (columns.length === 0) throw new Error(`migration 456: ${table} does not exist`);
    for (const sql of writeLogTriggerSql(table, columns, null)) dbi.exec(sql);
  }
}
