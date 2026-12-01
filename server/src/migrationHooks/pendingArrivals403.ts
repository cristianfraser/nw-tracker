import type { Database as DatabaseType } from "better-sqlite3";
import { writeLogTriggerSql } from "../markInputTriggers.js";

/**
 * Migration 403 hook: the write-log triggers of `pending_arrivals` (the calendar and the home
 * tile list the pending ones; an ingest write or a hand cancel drops what reads them). Pure.
 */
export function runPendingArrivals403(dbi: DatabaseType): void {
  const columns = (dbi.prepare(`SELECT name FROM pragma_table_info('pending_arrivals')`).all() as { name: string }[]).map((c) => c.name);
  if (columns.length === 0) throw new Error("migration 403: table pending_arrivals does not exist");
  for (const sql of writeLogTriggerSql("pending_arrivals", columns, null)) dbi.exec(sql);
}
