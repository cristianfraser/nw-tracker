import type { Database as DatabaseType } from "better-sqlite3";
import { writeLogTriggerSql } from "../markInputTriggers.js";

/**
 * Migration 398 hook: the write-log triggers of `income_regimes` and `income_regime_lines` (a
 * regime edit rebuilds the flows overview and the income page, whose projection it drives). Pure.
 */
export function runIncomeRegimes398(dbi: DatabaseType): void {
  for (const table of ["income_regimes", "income_regime_lines"]) {
    const columns = (dbi.prepare(`SELECT name FROM pragma_table_info(?)`).all(table) as { name: string }[]).map((c) => c.name);
    if (columns.length === 0) throw new Error(`migration 398: table ${table} does not exist`);
    for (const sql of writeLogTriggerSql(table, columns, null)) dbi.exec(sql);
  }
}
