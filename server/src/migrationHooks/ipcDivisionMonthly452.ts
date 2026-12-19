import type { Database as DatabaseType } from "better-sqlite3";
import { writeLogTriggerSql } from "../markInputTriggers.js";

/** Migration 452: the new `ipc_division_monthly` table's write-log triggers (a market table like `ipc_daily`). */
export function runIpcDivisionMonthly452(dbi: DatabaseType): void {
  const columns = (dbi.prepare(`SELECT name FROM pragma_table_info('ipc_division_monthly')`).all() as { name: string }[]).map((c) => c.name);
  if (columns.length === 0) throw new Error("migration 452: ipc_division_monthly does not exist");
  for (const sql of writeLogTriggerSql("ipc_division_monthly", columns, null)) dbi.exec(sql);
}
