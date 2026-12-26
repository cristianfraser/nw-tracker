/**
 * The agreed payment of a fixed loan, and whether it still holds. After a prepayment the bank lowers the
 * cuota and keeps the term, so a figure stated before the loan's last prepayment is the old cuota: it is
 * outdated until a person or the lender states the payment again, whatever the new figure is. A payment
 * stated on the prepayment's own day counts as the new one. A leaf over the statements and the prepayments.
 */
import { db } from "./db.js";
import { isDeptoPrepagoCuota } from "./deptoDividendosLedger.js";
import { fieldStatementsOfLoan, isPersonsStatement } from "./loanFieldStatements.js";
import { requireAt } from "./requireAt.js";

/** The day of the loan's last prepayment in the ledger, or of the last on or before `until`; null with none. */
export function lastPrepaymentOn(loanAccountId: number, until?: string): string | null {
  const rows = db
    .prepare(
      `SELECT p.cuota, m.occurred_on FROM loan_payments p JOIN movements m ON m.id = p.movement_id
       WHERE p.loan_account_id = ? AND p.leg = 'property' ORDER BY m.occurred_on DESC`
    )
    .all(loanAccountId) as { cuota: string; occurred_on: string }[];
  return rows.find((r) => isDeptoPrepagoCuota(r.cuota) && (until == null || r.occurred_on <= until))?.occurred_on ?? null;
}

type AgreedPayment = {
  value: number;
  stated_on: string;
  /** The day of the prepayment it was stated before; null while it holds. */
  outdated_by: string | null;
};

/**
 * The agreed payment on file: the lender's word before the person's, as any field, but one that holds
 * before one that is outdated, so a person's answer after a prepayment is read until the lender's next word.
 * When a later prepayment outdated them all, the newest is the last cuota known, whoever stated it.
 */
export function agreedPaymentOf(loanAccountId: number): AgreedPayment | null {
  const stated = fieldStatementsOfLoan(loanAccountId).filter((s) => s.field === "loan.agreed_payment");
  if (stated.length === 0) return null;
  const prepaidOn = lastPrepaymentOn(loanAccountId);
  const holding = stated.filter((s) => prepaidOn == null || s.stated_on >= prepaidOn);
  const newest = stated.map((s) => s.stated_on).reduce((a, b) => (b > a ? b : a));
  const pool = holding.length > 0 ? holding : stated.filter((s) => s.stated_on === newest);
  const read = pool.find((s) => !isPersonsStatement(s)) ?? requireAt(pool, 0, "agreed payment statements");
  if (typeof read.value !== "number") throw new Error(`loan ${loanAccountId}: loan.agreed_payment is not a number`);
  return { value: read.value, stated_on: read.stated_on, outdated_by: holding.length > 0 ? null : prepaidOn };
}
