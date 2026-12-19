import type { Database as DatabaseType } from "better-sqlite3";
import { writeLogTriggerSql } from "../markInputTriggers.js";

/** Migration 454: the new `instrument_issuers` table's write-log triggers. */
export function runInstrumentIssuers454(dbi: DatabaseType): void {
  const columns = (dbi.prepare(`SELECT name FROM pragma_table_info('instrument_issuers')`).all() as { name: string }[]).map((c) => c.name);
  if (columns.length === 0) throw new Error("migration 454: instrument_issuers does not exist");
  for (const sql of writeLogTriggerSql("instrument_issuers", columns, null)) dbi.exec(sql);
}
