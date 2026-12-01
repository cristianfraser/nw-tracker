import type { Database as DatabaseType } from "better-sqlite3";
import { writeLogTriggerSql } from "../markInputTriggers.js";

/**
 * Migration 404 hook: the write-log triggers of the rebuilt `income_regimes` (the drop took the
 * ones migration 398 installed) and of the new `income_regime_us_elections`, from each table's
 * columns as they stand. Pure.
 */
export function runIncomeRegimeJurisdiction404(dbi: DatabaseType): void {
  for (const table of ["income_regimes", "income_regime_us_elections"]) {
    const columns = (dbi.prepare(`SELECT name FROM pragma_table_info(?)`).all(table) as { name: string }[]).map((c) => c.name);
    if (columns.length === 0) throw new Error(`migration 404: table ${table} does not exist`);
    for (const sql of writeLogTriggerSql(table, columns, null)) dbi.exec(sql);
  }
}
