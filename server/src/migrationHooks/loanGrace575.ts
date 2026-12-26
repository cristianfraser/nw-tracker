import type { Database as DatabaseType } from "better-sqlite3";
import { CURRENT_MARK_INPUT_SPECS, markInputTriggerSql, writeLogTriggerSql } from "../markInputTriggers.js";

/** Migration 575: the rebuilt table's triggers. A loan's stated fields are a mark input from here on. */
export function runLoanGrace575(dbi: DatabaseType): void {
  const spec = CURRENT_MARK_INPUT_SPECS.find((s) => s.table === "loan_field_statements");
  if (!spec) throw new Error("migration 575: no mark spec for loan_field_statements");
  const columns = (dbi.prepare(`SELECT name FROM pragma_table_info('loan_field_statements')`).all() as { name: string }[]).map((c) => c.name);
  for (const sql of [...markInputTriggerSql(spec), ...writeLogTriggerSql(spec.table, columns, spec.watch)]) dbi.exec(sql);
}
