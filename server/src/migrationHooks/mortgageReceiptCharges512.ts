import type { Database as DatabaseType } from "better-sqlite3";
import { writeLogTriggerSql } from "../markInputTriggers.js";
import { reinstallLoanPaymentUpdateTrigger } from "./loanPaymentUpdateTrigger.js";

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
  reinstallLoanPaymentUpdateTrigger(dbi, "migration 512");
}
