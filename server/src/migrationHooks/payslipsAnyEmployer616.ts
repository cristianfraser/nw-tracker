import type { Database as DatabaseType } from "better-sqlite3";
import { writeLogTriggerSql } from "../markInputTriggers.js";
import { reinstallTableTriggersInOrder } from "./tableTriggerReinstall.js";

const LABEL = "migration 616";

/** Migration 616: the write triggers of the rebuilt `payslip_lines`, and the new columns in the update trigger of `payroll_work_earnings`. */
export function runPayslipsAnyEmployer616(dbi: DatabaseType): void {
  const columnsOf = (table: string) => (dbi.prepare(`SELECT name FROM pragma_table_info(?) ORDER BY cid`).all(table) as { name: string }[]).map((c) => c.name);
  for (const sql of writeLogTriggerSql("payslip_lines", columnsOf("payslip_lines"), null)) dbi.exec(sql);
  const update = writeLogTriggerSql("payroll_work_earnings", columnsOf("payroll_work_earnings"), null).at(-1);
  if (!update) throw new Error(`${LABEL}: no update trigger for payroll_work_earnings`);
  reinstallTableTriggersInOrder(dbi, "payroll_work_earnings", { write_log_payroll_work_earnings_au: update }, LABEL);
}
