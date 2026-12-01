import type { Database as DatabaseType } from "better-sqlite3";
import { writeLogTriggerSql } from "../markInputTriggers.js";

/**
 * Migration 405 hook: the write-log triggers of the delivery tables (the calendar lists open
 * shipments; an ingest write or a by-hand change drops what reads them). Pure.
 */
export function runDeliveries405(dbi: DatabaseType): void {
  for (const table of ["purchase_orders", "shipments", "shipment_date_readings"]) {
    const columns = (dbi.prepare(`SELECT name FROM pragma_table_info(?)`).all(table) as { name: string }[]).map((c) => c.name);
    if (columns.length === 0) throw new Error(`migration 405: table ${table} does not exist`);
    for (const sql of writeLogTriggerSql(table, columns, null)) dbi.exec(sql);
  }
}
