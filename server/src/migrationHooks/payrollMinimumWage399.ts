import type { Database as DatabaseType } from "better-sqlite3";
import { writeLogTriggerSql } from "../markInputTriggers.js";
import { reinstallTableTriggersInOrder } from "./tableTriggerReinstall.js";

/**
 * Migration 399 hook: `payroll_parameters` gained `minimum_wage`, and its write-log UPDATE trigger
 * names the columns it watches, so it is re-created over the table's columns now (keeping the
 * table's trigger order, as migration 397 does). Pure: no `db` import.
 */
export function runPayrollMinimumWage399(dbi: DatabaseType): void {
  const table = "payroll_parameters";
  const columns = (dbi.prepare(`SELECT name FROM pragma_table_info(?)`).all(table) as { name: string }[]).map((c) => c.name);
  if (!columns.includes("minimum_wage")) throw new Error("migration 399: payroll_parameters has no minimum_wage column");
  const update = writeLogTriggerSql(table, columns, null).at(-1)!;
  reinstallTableTriggersInOrder(dbi, table, { [`write_log_${table}_au`]: update }, "migration 399");
}
