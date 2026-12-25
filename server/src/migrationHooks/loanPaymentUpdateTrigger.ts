import type { Database as DatabaseType } from "better-sqlite3";
import { writeLogTriggerSql } from "../markInputTriggers.js";
import { reinstallTableTriggersInOrder } from "./tableTriggerReinstall.js";

/** What the ledger's own triggers of `loan_payments` watch, as of migration 512. */
const LOAN_PAYMENTS_WATCH = [
  "movement_id", "leg", "cuota", "loan_currency", "balance_after_minor", "payment_currency",
  "principal_minor", "extra_principal_minor", "interest_minor",
];

/** The update trigger of `loan_payments` over the columns the table has now: run by each migration that adds one. */
export function reinstallLoanPaymentUpdateTrigger(dbi: DatabaseType, label: string): void {
  const columns = (dbi.prepare(`SELECT name FROM pragma_table_info('loan_payments') ORDER BY cid`).all() as { name: string }[]).map((c) => c.name);
  const update = writeLogTriggerSql("loan_payments", columns, LOAN_PAYMENTS_WATCH).at(-1);
  if (!update) throw new Error(`${label}: no update trigger for loan_payments`);
  reinstallTableTriggersInOrder(dbi, "loan_payments", { write_log_loan_payments_au: update }, label);
}
