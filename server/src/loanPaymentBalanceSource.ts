/**
 * Whether the balance after a payment is the lender's (`loan_payments.balance_derived` = 0) or worked out
 * by the app (1: from the balance before or after it and the capital paid). A derived one stands until
 * the lender states the balance of that payment, which then takes its place. A leaf.
 */
import { db } from "./db.js";
import { loanPaymentMinor } from "./deptoDividendosLedger.js";

export function markBalanceDerived(movementIds: readonly number[]): void {
  const mark = db.prepare(`UPDATE loan_payments SET balance_derived = 1 WHERE movement_id = ?`);
  for (const id of movementIds) mark.run(id);
}

type Payment = { cuota: string; occurred_on: string; loan_currency: string };

/** Whether the balance after a payment is derived (both legs of one say the same). */
export function balanceIsDerived(loanAccountId: number, payment: Payment): boolean {
  return (
    db
      .prepare(
        `SELECT 1 FROM loan_payments p JOIN movements m ON m.id = p.movement_id
         WHERE p.loan_account_id = ? AND p.cuota = ? AND m.occurred_on = ? AND p.balance_derived = 1`
      )
      .get(loanAccountId, payment.cuota, payment.occurred_on) !== undefined
  );
}

/** Puts the lender's balance after a payment in the place of the derived one, on both legs. */
export function stateDerivedBalance(loanAccountId: number, payment: Payment, balance: number): void {
  db.prepare(
    `UPDATE loan_payments SET balance_after_minor = ?, balance_derived = 0
     WHERE loan_account_id = ? AND cuota = ? AND balance_derived = 1 AND movement_id IN (SELECT id FROM movements WHERE occurred_on = ?)`
  ).run(loanPaymentMinor(balance, payment.loan_currency), loanAccountId, payment.cuota, payment.occurred_on);
}
