/**
 * The prepayments a person typed that the ledger cannot take yet (`loan_stated_prepayments`,
 * migration 546): the cuotas before them are still to come from the lender. `loanFillForward.ts`
 * writes each when it reaches its day, and the row then goes. A leaf.
 */
import { db } from "./db.js";
import { fromMinorIn, toMinorIn } from "./displayUnits.js";

export type StatedPrepayment = {
  id: number;
  /** The confirmed bank debit it was typed for, or null. */
  flowId: number | null;
  paidOn: string;
  amount: number;
  paymentCurrency: string;
  split: { capital: number; interest: number; charge: number } | null;
  loanCurrency: string;
  balanceAfter: number | null;
};

type Row = {
  id: number; flow_id: number | null; paid_on: string; payment_currency: string; amount_minor: number; capital_minor: number | null;
  interest_minor: number | null; charge_minor: number | null; loan_currency: string; balance_after_minor: number | null;
};

export function statedPrepayments(loanAccountId: number): StatedPrepayment[] {
  const rows = db
    .prepare(
      `SELECT id, flow_id, paid_on, payment_currency, amount_minor, capital_minor, interest_minor, charge_minor, loan_currency, balance_after_minor
       FROM loan_stated_prepayments WHERE loan_account_id = ? ORDER BY paid_on, id`
    )
    .all(loanAccountId) as Row[];
  return rows.map((r) => {
    const pay = (v: number) => fromMinorIn(v, r.payment_currency);
    return {
      id: r.id, flowId: r.flow_id, paidOn: r.paid_on, amount: pay(r.amount_minor), paymentCurrency: r.payment_currency, loanCurrency: r.loan_currency,
      split:
        r.capital_minor == null || r.interest_minor == null || r.charge_minor == null
          ? null
          : { capital: pay(r.capital_minor), interest: pay(r.interest_minor), charge: pay(r.charge_minor) },
      balanceAfter: r.balance_after_minor == null ? null : fromMinorIn(r.balance_after_minor, r.loan_currency),
    };
  });
}

/** Keeps one; typed again for the same bank debit, it replaces the first. */
export function keepStatedPrepayment(loanAccountId: number, p: Omit<StatedPrepayment, "id">): void {
  const pay = (v: number | undefined) => (v == null ? null : toMinorIn(v, p.paymentCurrency));
  db.prepare(
    `INSERT INTO loan_stated_prepayments (loan_account_id, flow_id, paid_on, payment_currency, amount_minor, capital_minor, interest_minor, charge_minor, loan_currency, balance_after_minor)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (flow_id) DO UPDATE SET amount_minor = excluded.amount_minor, capital_minor = excluded.capital_minor, interest_minor = excluded.interest_minor,
       charge_minor = excluded.charge_minor, balance_after_minor = excluded.balance_after_minor`
  ).run(
    loanAccountId, p.flowId, p.paidOn, p.paymentCurrency, toMinorIn(p.amount, p.paymentCurrency), pay(p.split?.capital), pay(p.split?.interest), pay(p.split?.charge),
    p.loanCurrency, p.balanceAfter == null ? null : toMinorIn(p.balanceAfter, p.loanCurrency)
  );
}

/** Drops one; false when the loan has no such row. */
export function dropStatedPrepayment(loanAccountId: number, id: number): boolean {
  return db.prepare(`DELETE FROM loan_stated_prepayments WHERE loan_account_id = ? AND id = ?`).run(loanAccountId, id).changes > 0;
}
