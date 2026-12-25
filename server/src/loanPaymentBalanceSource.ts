/**
 * Whose the balance after a payment is: worked out by the app (`loan_payments.balance_derived` = 1: from
 * the balance before or after it and the capital paid), or stated by the lender or by a person who typed
 * it (`balance_stated_by`; NULL on rows older than the column). A derived or typed one stands until the
 * lender states the balance of that payment, which then takes its place. A leaf.
 */
import { db } from "./db.js";
import { loanPaymentMinor } from "./deptoDividendosLedger.js";

export type BalanceStater = "lender" | "person";

export function markBalanceDerived(movementIds: readonly number[]): void {
  const mark = db.prepare(`UPDATE loan_payments SET balance_derived = 1, balance_stated_by = NULL WHERE movement_id = ?`);
  for (const id of movementIds) mark.run(id);
}

export function markBalanceStatedBy(movementIds: readonly number[], by: BalanceStater): void {
  const mark = db.prepare(`UPDATE loan_payments SET balance_derived = 0, balance_stated_by = ? WHERE movement_id = ?`);
  for (const id of movementIds) mark.run(by, id);
}

type Payment = { cuota: string; occurred_on: string; loan_currency: string };

/** Whose the balance after a payment is (both legs of one say the same); null when it is not on record. */
export function balanceSourceOf(loanAccountId: number, payment: Payment): BalanceStater | "derived" | null {
  const row = db
    .prepare(
      `SELECT p.balance_derived AS derived, p.balance_stated_by AS stated FROM loan_payments p JOIN movements m ON m.id = p.movement_id
       WHERE p.loan_account_id = ? AND p.cuota = ? AND m.occurred_on = ? LIMIT 1`
    )
    .get(loanAccountId, payment.cuota, payment.occurred_on) as { derived: 0 | 1; stated: BalanceStater | null } | undefined;
  if (!row) throw new Error(`loan ${loanAccountId} has no payment ${payment.cuota} of ${payment.occurred_on}`);
  return row.derived === 1 ? "derived" : row.stated;
}

/** Puts the lender's balance after a payment in the place of a derived or typed one, on both legs. */
export function stateLenderBalance(loanAccountId: number, payment: Payment, balance: number): void {
  db.prepare(
    `UPDATE loan_payments SET balance_after_minor = ?, balance_derived = 0, balance_stated_by = 'lender'
     WHERE loan_account_id = ? AND cuota = ? AND (balance_derived = 1 OR balance_stated_by = 'person') AND movement_id IN (SELECT id FROM movements WHERE occurred_on = ?)`
  ).run(loanPaymentMinor(balance, payment.loan_currency), loanAccountId, payment.cuota, payment.occurred_on);
}
