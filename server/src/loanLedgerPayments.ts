/**
 * The payments of a loan's ledger with whose they are, and taking one out: a prepayment goes back to the ones
 * that wait with all that was said of it. Who decides to is `loanLedgerRework.ts` (a person's change) and
 * `mortgageLenderReadings.ts` (a cuota of the lender that belongs before it).
 */
import { db } from "./db.js";
import {
  isDeptoPrepagoCuota,
  loanPaymentRowSql,
  type DeptoMortgageSheetRow,
  type LoanPaymentRow,
} from "./deptoDividendosLedger.js";
import { deptoLedgerForLoan } from "./deptoLedgerFromMovements.js";
import { roundToCurrency } from "./displayUnits.js";
import type { BalanceStater } from "./loanPaymentBalanceSource.js";
import { paymentMovementIds } from "./loanPrepaymentLedger.js";
import { keepStatedPrepayment, type CapitalSource } from "./loanStatedPrepayments.js";
import { deleteMovements, movementRecordsNaming } from "./movementWrites.js";

type Leg = LoanPaymentRow & {
  occurred_on: string; flow_id: number; balance_derived: 0 | 1; balance_stated_by: BalanceStater | null;
  capital_source: CapitalSource | null; parts_difference_reason: string | null; tie_flow_id: number | null;
};
/** A payment of the ledger: its row as read, its property leg, and the balance before it. */
export type LedgerPayment = { sheet: DeptoMortgageSheetRow; leg: Leg; before: number | null };

const keyOf = (p: { cuota: string; occurred_on: string }): string => `${p.occurred_on}|${p.cuota}`;

/** The loan's payments in the ledger's order, the opening one first. */
export function ledgerPayments(loanId: number): LedgerPayment[] {
  const legs = db
    .prepare(
      `SELECT ${loanPaymentRowSql()}, m.occurred_on, m.flow_id, p.balance_derived, p.balance_stated_by, p.capital_source,
              p.parts_difference_reason, t.flow_id AS tie_flow_id
       FROM loan_payments p JOIN movements m ON m.id = p.movement_id LEFT JOIN loan_prepayment_ties t ON t.property_movement_id = p.movement_id
       WHERE p.loan_account_id = ? AND p.leg = 'property'`
    )
    .all(loanId) as Leg[];
  const byKey = new Map(legs.map((l) => [keyOf(l), l]));
  const ledger = deptoLedgerForLoan(loanId);
  return ledger.map((sheet, i) => {
    const leg = byKey.get(keyOf(sheet));
    if (!leg) throw new Error(`loan ${loanId}: ${sheet.cuota} of ${sheet.occurred_on} has no property leg on file`);
    return { sheet, leg, before: ledger[i - 1]?.credito_restante_uf ?? null };
  });
}

export const isPrepayment = (p: LedgerPayment): boolean => isDeptoPrepagoCuota(p.sheet.cuota);
export const nameOf = (p: LedgerPayment): string => (isPrepayment(p) ? `the prepayment of ${p.sheet.occurred_on}` : `cuota ${p.sheet.cuota} of ${p.sheet.occurred_on}`);

export type BankLink = { flow_id: number; portion: string; piece_seq: number; account_id: number; payment_clp: number; amortization_clp: number; fee_minor: number | null };

/** The bank movements a person linked to a payment; the sync makes its own again. */
export const personsLinksTo = (p: LedgerPayment): BankLink[] =>
  db
    .prepare(
      `SELECT l.flow_id, l.portion, l.piece_seq, l.account_id, l.payment_clp, l.amortization_clp,
              (SELECT f.amount_minor FROM flow_parts f WHERE f.flow_id = l.flow_id AND f.kind = 'bank_fee') AS fee_minor
       FROM flow_links l WHERE l.kind = 'funded_deposit' AND l.link_source = 'manual' AND l.counterpart_flow_id = ?`
    )
    .all(p.leg.flow_id) as BankLink[];

/** Whether a person linked or confirmed a bank movement as this payment. */
export const isBankLinked = (p: LedgerPayment): boolean => p.leg.tie_flow_id != null || personsLinksTo(p).length > 0;

/** Deletes payments, with the bank's fee stated on the debits linked to them: their links go by themselves. */
export function deletePayments(payments: readonly LedgerPayment[]): void {
  for (const { leg } of payments) {
    db.prepare(`DELETE FROM flow_parts WHERE kind = 'bank_fee' AND flow_id IN (SELECT flow_id FROM flow_links WHERE kind = 'funded_deposit' AND counterpart_flow_id = ?)`).run(leg.flow_id);
    deleteMovements(paymentMovementIds(leg.movement_id));
  }
}

/** Puts a prepayment taken from the ledger back among the ones that wait, with what a person or a document said of it. */
export function letWait(loanId: number, { sheet, leg, before }: LedgerPayment): void {
  const split = leg.extra_principal != null && leg.interest != null ? { capital: leg.extra_principal, interest: leg.interest, charge: leg.prepayment_charge ?? 0 } : null;
  const stated = leg.balance_derived === 0;
  // A confirmed debit waits by its tie; typed figures are kept beside it only when there are some.
  if (leg.tie_flow_id != null && !stated && !split && leg.capital_source == null) return;
  if (leg.capital_source != null && (before == null || leg.balance_after == null)) throw new Error(`loan ${loanId}: ${sheet.cuota} has a capital and no balances around it`);
  keepStatedPrepayment(loanId, {
    flowId: leg.tie_flow_id, paidOn: sheet.occurred_on, amount: sheet.pago_clp, paymentCurrency: leg.payment_currency, loanCurrency: leg.loan_currency, split,
    balanceAfter: stated ? leg.balance_after : null, balanceBy: stated ? (leg.balance_stated_by ?? "person") : null,
    capital: leg.capital_source == null || before == null || leg.balance_after == null ? null : { loan: roundToCurrency(before - leg.balance_after, leg.loan_currency), source: leg.capital_source },
  });
}

/** Whether a record other than the loan's names a payment's movements: they cannot be written again then. */
export const isNamedElsewhere = (p: LedgerPayment): boolean =>
  paymentMovementIds(p.leg.movement_id).some((id) => movementRecordsNaming(id).some((t) => t !== "loan_payments"));

/** Takes prepayments out of the ledger with their ties kept, and lets each wait. */
export function putPrepaymentsBack(loanId: number, prepayments: readonly LedgerPayment[]): void {
  // Before its movement goes: the tie would go with it.
  for (const p of prepayments) db.prepare(`UPDATE loan_prepayment_ties SET property_movement_id = NULL WHERE property_movement_id = ?`).run(p.leg.movement_id);
  deletePayments(prepayments);
  for (const p of prepayments) letWait(loanId, p);
}

/**
 * The prepayments at the ledger's end wait again when a cuota paid on `day`, before them, has come from the lender: they
 * were written with nothing after the cuotas there were. One a person linked to a bank movement by hand stays, and so
 * does one whose balance the lender states: the fill then says what does not follow.
 */
export function letLastPrepaymentsWait(loanId: number, day: string): void {
  const payments = ledgerPayments(loanId);
  const lastCuota = payments.reduce((last, p, i) => (isPrepayment(p) ? last : i), -1);
  const end = payments.slice(lastCuota + 1).filter((p) => p.sheet.occurred_on > day);
  const stays = (p: LedgerPayment): boolean =>
    p.leg.origin !== "manual" || p.leg.balance_stated_by === "lender" || personsLinksTo(p).length > 0 || isNamedElsewhere(p);
  if (end.length > 0 && !end.some(stays)) putPrepaymentsBack(loanId, end);
}
