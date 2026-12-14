import type { Database as DatabaseType } from "better-sqlite3";
import { writeLogTriggerSql } from "../markInputTriggers.js";
import { reinstallTableTriggersInOrder } from "./tableTriggerReinstall.js";

/**
 * Migration 430 hook: the `shipments` write-log update trigger re-created with the carrier's stage
 * and latest event among the watched columns, in its place among the table's triggers. Pure: no
 * `db` import.
 */
export function runShipmentCarrierStage430(dbi: DatabaseType): void {
  const table = "shipments";
  const columns = (dbi.prepare(`SELECT name FROM pragma_table_info(?)`).all(table) as { name: string }[]).map((c) => c.name);
  for (const c of ["carrier_stage", "last_event_at", "last_event_place"]) {
    if (!columns.includes(c)) throw new Error(`migration 430: shipments has no ${c} column`);
  }
  const update = writeLogTriggerSql(table, columns, null).at(-1)!;
  if (!/carrier_stage/.test(update) || !/last_event_at/.test(update)) throw new Error("migration 430: the write-log builder does not watch the carrier's stage");
  reinstallTableTriggersInOrder(dbi, table, { [`write_log_${table}_au`]: update }, "migration 430");
}
