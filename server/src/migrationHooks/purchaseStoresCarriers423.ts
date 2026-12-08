import type { Database as DatabaseType } from "better-sqlite3";
import { writeLogTriggerSql } from "../markInputTriggers.js";

/**
 * Migration 423: the write-log triggers of the new `purchase_stores` and `shipment_carriers` and of
 * the rebuilt `purchase_orders` and `shipments` (dropping the old tables dropped theirs), built over
 * each table's columns as they stand now.
 */
export function runPurchaseStoresCarriers423(dbi: DatabaseType): void {
  for (const table of ["purchase_stores", "shipment_carriers", "purchase_orders", "shipments"]) {
    const columns = (dbi.prepare(`SELECT name FROM pragma_table_info(?)`).all(table) as { name: string }[]).map((c) => c.name);
    if (columns.length === 0) throw new Error(`migration 423: ${table} does not exist`);
    const installed = dbi.prepare(`SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ?`).get(table) as { n: number };
    if (installed.n > 0) throw new Error(`migration 423: ${table} already has triggers`);
    for (const sql of writeLogTriggerSql(table, columns, null)) dbi.exec(sql);
  }
}
