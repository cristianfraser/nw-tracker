import type { Database as DatabaseType } from "better-sqlite3";
import { writeLogTriggerSql } from "../markInputTriggers.js";
import { reinstallTableTriggersInOrder } from "./tableTriggerReinstall.js";

/** What the ledger's own triggers of `loan_payments` watch, as of this migration. */
const LOAN_PAYMENTS_WATCH = [
  "movement_id", "leg", "cuota", "loan_currency", "balance_after_minor", "payment_currency",
  "principal_minor", "extra_principal_minor", "interest_minor",
];

/** Migration 512: the write-log triggers of the rebuilt receipts table and of the loans' credits. */
export function runMortgageReceiptCharges512(dbi: DatabaseType): void {
  const tables = {
    mortgage_payment_receipts: [
      "id", "lender", "transaction_id", "paid_on", "amount_clp", "credit_number", "dividend_number", "due_on", "flow_id", "message_id", "created_at",
    ],
    loan_lender_credits: ["loan_account_id", "lender", "credit_number", "created_at"],
  };
  for (const [table, columns] of Object.entries(tables)) {
    for (const sql of writeLogTriggerSql(table, columns, null)) dbi.exec(sql);
  }
  // `balance_derived` joins the update trigger: a figure that stops being derived is a write.
  const columns = (dbi.prepare(`SELECT name FROM pragma_table_info('loan_payments') ORDER BY cid`).all() as { name: string }[]).map((c) => c.name);
  const update = writeLogTriggerSql("loan_payments", columns, LOAN_PAYMENTS_WATCH).at(-1);
  if (!update) throw new Error("migration 512: no update trigger for loan_payments");
  reinstallTableTriggersInOrder(dbi, "loan_payments", { write_log_loan_payments_au: update }, "migration 512");
}
