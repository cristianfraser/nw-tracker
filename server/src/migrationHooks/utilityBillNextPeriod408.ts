import type { Database as DatabaseType } from "better-sqlite3";
import { writeLogTriggerSql } from "../markInputTriggers.js";
import { reinstallTableTriggersInOrder } from "./tableTriggerReinstall.js";

/**
 * Migration 408 hook: `utility_bills` gained `next_period_from` / `next_period_to`, and its
 * write-log UPDATE trigger names the columns it watches, so it is re-created over the table's
 * columns now (keeping the table's trigger order, as migrations 397 and 406 do). Pure: no `db` import.
 */
export function runUtilityBillNextPeriod408(dbi: DatabaseType): void {
  const table = "utility_bills";
  const columns = (dbi.prepare(`SELECT name FROM pragma_table_info(?)`).all(table) as { name: string }[]).map((c) => c.name);
  if (!columns.includes("next_period_from") || !columns.includes("next_period_to")) {
    throw new Error("migration 408: utility_bills has no next_period_from / next_period_to column");
  }
  const update = writeLogTriggerSql(table, columns, null).at(-1)!;
  reinstallTableTriggersInOrder(dbi, table, { [`write_log_${table}_au`]: update }, "migration 408");
}
