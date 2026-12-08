import type { Database as DatabaseType } from "better-sqlite3";
import { writeLogTriggerSql } from "../markInputTriggers.js";
import { reinstallTableTriggersInOrder } from "./tableTriggerReinstall.js";

/**
 * Migration 424 hook: the `shipments` write-log update trigger re-created without the tracker's
 * stamps (`tracked_at`, `carrier_asked_at`), in its place among the table's triggers. Pure: no `db`
 * import.
 */
export function runShipmentTrackingStampsUnlogged424(dbi: DatabaseType): void {
  const table = "shipments";
  const columns = (dbi.prepare(`SELECT name FROM pragma_table_info(?)`).all(table) as { name: string }[]).map((c) => c.name);
  if (!columns.includes("tracked_at") || !columns.includes("carrier_asked_at")) {
    throw new Error("migration 424: shipments has no tracked_at / carrier_asked_at column");
  }
  const update = writeLogTriggerSql(table, columns, null).at(-1)!;
  if (/tracked_at|carrier_asked_at/.test(update)) throw new Error("migration 424: the write-log builder still watches the tracker's stamps");
  reinstallTableTriggersInOrder(dbi, table, { [`write_log_${table}_au`]: update }, "migration 424");
}
