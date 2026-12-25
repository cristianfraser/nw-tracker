/**
 * The prepayments a person typed that the ledger cannot take yet (`loan_stated_prepayments`,
 * migration 546): the cuotas before them are still to come from the lender. `loanFillForward.ts`
 * writes each when it reaches its day, and the row then goes. A confirmed bank debit has one too once a
 * person gave a figure for it, or said yes to the one the app proposed (migration 560). A leaf.
 */
import { db } from "./db.js";
import { fromMinorIn, toMinorIn } from "./displayUnits.js";
import type { BalanceStater } from "./loanPaymentBalanceSource.js";

/** Who said what a prepayment took off the debt: a yes to the app's own figure, or a figure of the person's. */
export type CapitalSource = "confirmed" | "typed";
export type PersonsCapital = { loan: number; source: CapitalSource };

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
  /** Whose that balance is: a prepayment taken back from the ledger keeps the lender's word on it. Null with no balance. */
  balanceBy: BalanceStater | null;
  /** What it took off the debt, in the loan's currency, when a person said it. */
  capital: PersonsCapital | null;
};

type Row = {
  id: number; flow_id: number | null; paid_on: string; payment_currency: string; amount_minor: number; capital_minor: number | null;
  interest_minor: number | null; charge_minor: number | null; loan_currency: string; balance_after_minor: number | null;
  capital_loan_minor: number | null; capital_source: CapitalSource | null; balance_stated_by: BalanceStater | null;
};

export function statedPrepayments(loanAccountId: number): StatedPrepayment[] {
  const rows = db
    .prepare(
      `SELECT id, flow_id, paid_on, payment_currency, amount_minor, capital_minor, interest_minor, charge_minor, loan_currency, balance_after_minor,
              capital_loan_minor, capital_source, balance_stated_by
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
      balanceAfter: r.balance_after_minor == null ? null : fromMinorIn(r.balance_after_minor, r.loan_currency), balanceBy: r.balance_stated_by,
      capital: r.capital_loan_minor == null || r.capital_source == null ? null : { loan: fromMinorIn(r.capital_loan_minor, r.loan_currency), source: r.capital_source },
    };
  });
}

/** Keeps one; typed again for the same bank debit, it replaces the first. */
export function keepStatedPrepayment(loanAccountId: number, p: Omit<StatedPrepayment, "id">): void {
  const pay = (v: number | undefined) => (v == null ? null : toMinorIn(v, p.paymentCurrency));
  db.prepare(
    `INSERT INTO loan_stated_prepayments (loan_account_id, flow_id, paid_on, payment_currency, amount_minor, capital_minor, interest_minor, charge_minor, loan_currency, balance_after_minor,
       capital_loan_minor, capital_source, balance_stated_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (flow_id) DO UPDATE SET amount_minor = excluded.amount_minor, capital_minor = excluded.capital_minor, interest_minor = excluded.interest_minor,
       charge_minor = excluded.charge_minor, balance_after_minor = excluded.balance_after_minor,
       capital_loan_minor = excluded.capital_loan_minor, capital_source = excluded.capital_source, balance_stated_by = excluded.balance_stated_by`
  ).run(
    loanAccountId, p.flowId, p.paidOn, p.paymentCurrency, toMinorIn(p.amount, p.paymentCurrency), pay(p.split?.capital), pay(p.split?.interest), pay(p.split?.charge),
    p.loanCurrency, p.balanceAfter == null ? null : toMinorIn(p.balanceAfter, p.loanCurrency),
    p.capital == null ? null : toMinorIn(p.capital.loan, p.loanCurrency), p.capital?.source ?? null, p.balanceBy
  );
}

/** Records what a person says one that waits took off the debt. */
export function stateCapitalOf(loanAccountId: number, p: StatedPrepayment, capital: PersonsCapital): void {
  db.prepare(`UPDATE loan_stated_prepayments SET capital_loan_minor = ?, capital_source = ? WHERE loan_account_id = ? AND id = ?`).run(
    toMinorIn(capital.loan, p.loanCurrency), capital.source, loanAccountId, p.id
  );
}

/**
 * Drops what a credit's documents gave the ones that wait: its balances, the capitals a person said yes to, which the app
 * had worked out from them, and the splits of its simulations. What a person typed stays, and a confirmed debit stays
 * the loan's: left with no figure, it waits by its tie.
 */
export function forgetLendersFigures(loanAccountId: number, credit: { lender: string; credit_number: string }): void {
  const its = `loan_account_id = @loan AND simulation_id IN (SELECT id FROM mortgage_prepayment_simulations WHERE lender = @lender AND credit_number = @credit_number)`;
  const of = { loan: loanAccountId, ...credit };
  db.prepare(
    `UPDATE loan_stated_prepayments SET capital_minor = NULL, interest_minor = NULL, charge_minor = NULL
     WHERE flow_id IN (SELECT flow_id FROM loan_prepayment_ties WHERE ${its})
       AND capital_minor = (SELECT s.capital_minor FROM loan_prepayment_ties t JOIN mortgage_prepayment_simulations s ON s.id = t.simulation_id WHERE t.flow_id = loan_stated_prepayments.flow_id)`
  ).run(of);
  db.prepare(`UPDATE loan_prepayment_ties SET simulation_id = NULL WHERE ${its}`).run(of);
  db.prepare(`UPDATE loan_stated_prepayments SET balance_after_minor = NULL, balance_stated_by = NULL WHERE loan_account_id = ? AND balance_stated_by = 'lender'`).run(loanAccountId);
  db.prepare(`UPDATE loan_stated_prepayments SET capital_loan_minor = NULL, capital_source = NULL WHERE loan_account_id = ? AND capital_source = 'confirmed'`).run(loanAccountId);
  db.prepare(`DELETE FROM loan_stated_prepayments WHERE loan_account_id = ? AND flow_id IS NOT NULL AND capital_minor IS NULL AND balance_after_minor IS NULL AND capital_loan_minor IS NULL`).run(loanAccountId);
}

/** Drops one; false when the loan has no such row. */
export function dropStatedPrepayment(loanAccountId: number, id: number): boolean {
  return db.prepare(`DELETE FROM loan_stated_prepayments WHERE loan_account_id = ? AND id = ?`).run(loanAccountId, id).changes > 0;
}
