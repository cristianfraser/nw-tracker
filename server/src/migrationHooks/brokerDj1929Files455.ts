import type { Database as DatabaseType } from "better-sqlite3";
import { writeLogTriggerSql } from "../markInputTriggers.js";

/** Migration 455: the new broker DJ 1929 tables' write-log triggers. */
export function runBrokerDj1929Files455(dbi: DatabaseType): void {
  for (const table of ["broker_dj1929_files", "broker_dj1929_rows"]) {
    const columns = (dbi.prepare(`SELECT name FROM pragma_table_info('${table}')`).all() as { name: string }[]).map((c) => c.name);
    if (columns.length === 0) throw new Error(`migration 455: ${table} does not exist`);
    for (const sql of writeLogTriggerSql(table, columns, null)) dbi.exec(sql);
  }
}
