/**
 * A prepayment corrected, removed or added between the payments a loan's ledger already has.
 *
 * Two ways, tried in order, so the ledger ends as if it had been right from the start:
 *
 * - **In place** ({@link inPlace}): the later payments stay, and the balances the app worked out after
 *   the change move by it, up to the next balance somebody stated. That one has to follow still.
 * - **Taken back** ({@link takeBack}): when it does not, or when nothing says what the prepayment took
 *   off the debt, the payments from there on go back to where they came from: a cuota to the reading of
 *   the lender that lists it (`mortgage_lender_readings.applied_at`), a prepayment to the ones that
 *   wait, with its figures and whose they are. `loanFillForward.ts` walks them again and stops, saying
 *   why, where the lender's balances are not explained. It starts at the day of the change, or earlier: at a
 *   prepayment whose capital a person confirmed from the debt's fall over the same days, since that
 *   figure may have been two prepayments.
 *
 * Refused, with nothing changed, when neither can be: a cuota that no reading on file lists cannot be
 * taken back, and what a person put on a cuota (a minimum, a bank link, its being logged by hand)
 * is only kept on one that is written again.
 */
import { daysBetweenIso } from "nw-tracker-contracts/formats/dates";
import { resolveAppMessages } from "./appMessages.js";
import { db } from "./db.js";
import {
  deptoPaymentHumanNote,
  isDeptoPieCuota,
  isDeptoPrepagoCuota,
  loanPaymentMinor,
  loanPaymentRowSql,
  loanToPaymentRate,
  type DeptoMortgageSheetRow,
  type LoanPaymentRow,
} from "./deptoDividendosLedger.js";
import { deptoLedgerForLoan } from "./deptoLedgerFromMovements.js";
import { roundToCurrency } from "./displayUnits.js";
import { InputError } from "./inputError.js";
import { dropLenderFields } from "./loanFieldStatements.js";
import { samePayment } from "./loanFillForward.js";
import { refuseLoanLenderCredit, type LenderCredit } from "./loanLenderCredits.js";
import { markBalanceDerived, type BalanceStater } from "./loanPaymentBalanceSource.js";
import { BALANCE_TOLERANCE, LEAST_CAPITAL_SHARE, LONGEST_CUOTA_GAP, paymentMovementIds, writePrepaymentRow } from "./loanPrepaymentLedger.js";
import { keepStatedPrepayment, statedPrepayments, type CapitalSource, type StatedPrepayment } from "./loanStatedPrepayments.js";
import { applyWaitingLenderReadings, creditKeysOfLoan, loanWaitsForItsReadings } from "./mortgageLenderReadings.js";
import { mortgageLenderQuoteForCuota } from "./mortgageLenderQuotes.js";
import { mortgageBalanceConditionKey, storedCuotaOf } from "./mortgageLenderStatementApply.js";
import { numericCuota } from "./mortgagePaymentCompute.js";
import { appliedLenderReadings, waitingLenderReadings, type WaitingLenderReading } from "./mortgageWaitingReadings.js";
import { deleteMovements, movementRecordsNaming, restateBankRowDocument } from "./movementWrites.js";

type Leg = LoanPaymentRow & {
  occurred_on: string; flow_id: number; balance_derived: 0 | 1; balance_stated_by: BalanceStater | null;
  capital_source: CapitalSource | null; parts_difference_reason: string | null; tie_flow_id: number | null;
};
/** A payment of the ledger: its row as read, its property leg, and the balance before it. */
export type LedgerPayment = { sheet: DeptoMortgageSheetRow; leg: Leg; before: number | null };
/** A prepayment as typed: no bank debit is confirmed for it. */
export type TypedPrepayment = Omit<StatedPrepayment, "id">;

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

const isPrepayment = (p: LedgerPayment): boolean => isDeptoPrepagoCuota(p.sheet.cuota);
const nameOf = (p: LedgerPayment): string => (isPrepayment(p) ? `the prepayment of ${p.sheet.occurred_on}` : `cuota ${p.sheet.cuota} of ${p.sheet.occurred_on}`);

type BankLink = { flow_id: number; portion: string; piece_seq: number; account_id: number; payment_clp: number; amortization_clp: number; fee_minor: number | null };

/** The bank movements a person linked to a payment; the sync makes its own again. */
const personsLinksTo = (p: LedgerPayment): BankLink[] =>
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
function deletePayments(payments: readonly LedgerPayment[]): void {
  for (const { leg } of payments) {
    db.prepare(`DELETE FROM flow_parts WHERE kind = 'bank_fee' AND flow_id IN (SELECT flow_id FROM flow_links WHERE kind = 'funded_deposit' AND counterpart_flow_id = ?)`).run(leg.flow_id);
    deleteMovements(paymentMovementIds(leg.movement_id));
  }
}

/** `after`: the balance the added prepayment leaves. `shifted`: the balances worked out that change. */
type Plan = { after: number | null; shifted: { payment: LedgerPayment; balance: number }[] };

/** The balance a prepayment with stated figures leaves of `prior`, or why it cannot. */
function balanceLeft(add: TypedPrepayment, prior: number): number | { problem: string } {
  const rate = loanToPaymentRate(add.loanCurrency, add.paymentCurrency, add.paidOn);
  if (rate == null) throw new Error(`no ${add.loanCurrency} rate on file on or before ${add.paidOn}`);
  const capital = add.split ? add.split.capital / rate : null;
  const after = add.balanceAfter ?? (capital == null ? null : roundToCurrency(prior - capital, add.loanCurrency));
  if (after == null) return { problem: `nothing says what the prepayment of ${add.paidOn} took off the debt: give the balance the lender states after it, or how it split` };
  const [drop, paid] = [prior - after, add.amount / rate];
  const fits = after >= 0 && drop <= paid + BALANCE_TOLERANCE && drop >= paid * LEAST_CAPITAL_SHARE - BALANCE_TOLERANCE && (capital == null || Math.abs(drop - capital) <= BALANCE_TOLERANCE);
  return fits ? after : { problem: `the balance would go from ${prior} to ${after}, which a prepayment of ${add.amount} ${add.paymentCurrency.toUpperCase()} on ${add.paidOn} does not explain` };
}

/** The balances of `rest` with `add` before its payment `at`, or why one of them cannot be. */
function balancesWith(rest: readonly LedgerPayment[], at: number, add: TypedPrepayment | null): Plan | { problem: string } {
  const plan: Plan = { after: null, shifted: [] };
  let owed: number | null = null;
  for (let i = 0; i <= rest.length; i += 1) {
    if (add && i === at) {
      if (owed == null) return { problem: `the ledger has no balance on or before ${add.paidOn}` };
      const left = balanceLeft(add, owed);
      if (typeof left !== "number") return left;
      plan.after = owed = left;
    }
    const p = rest[i];
    const own = p?.sheet.credito_restante_uf;
    if (!p || own == null) continue;
    if (owed == null || p.before == null || Math.abs(owed - p.before) < 1e-9) {
      owed = own;
      continue;
    }
    if (p.leg.balance_derived === 1) {
      owed = roundToCurrency(owed - (p.before - own), p.sheet.loan_currency);
      if (owed < 0) return { problem: `the balance after ${nameOf(p)} would be below zero` };
      plan.shifted.push({ payment: p, balance: owed });
      continue;
    }
    // A stated balance stands: what comes before has to lead to it, as it did or by the payment's own capital.
    const start = p.sheet.amortizacion_total_uf == null ? null : own + p.sheet.amortizacion_total_uf;
    if (Math.abs(owed - p.before) > BALANCE_TOLERANCE && !(start != null && Math.abs(owed - start) <= BALANCE_TOLERANCE)) {
      return { problem: `the balance on file after ${nameOf(p)} (${own}) was stated, not worked out, and would not follow from the ${owed} owed before it` };
    }
    owed = own;
  }
  return plan;
}

/** Changes the ledger without touching the other payments but for the balances worked out; or says why it cannot. */
function inPlace(loanId: number, without: LedgerPayment | null, add: TypedPrepayment | null): { problem: string } | null {
  const payments = ledgerPayments(loanId);
  const rest = payments.filter((p) => p.leg.movement_id !== without?.leg.movement_id);
  const from = without ? payments.findIndex((p) => p.leg.movement_id === without.leg.movement_id) : rest.length;
  // The lender's own balance after it cannot go with it: what it states has to be walked again.
  const lenders = without?.leg.balance_stated_by === "lender";
  if (lenders && !add) return { problem: `the lender states the balance after ${nameOf(without)}` };
  const fits: (Plan | { problem: string })[] = [];
  if (!add) fits.push(balancesWith(rest, rest.length, null));
  else {
    // After every payment of its day, or before some of them.
    const last = rest.filter((p) => p.sheet.occurred_on <= add.paidOn).length;
    const first = Math.max(1, rest.filter((p) => p.sheet.occurred_on < add.paidOn).length);
    const prior = rest[last - 1];
    if (last === rest.length && loanWaitsForItsReadings(loanId)) return { problem: "the lender's cuotas after it wait" };
    if (prior && daysBetweenIso(prior.sheet.occurred_on, add.paidOn) > LONGEST_CUOTA_GAP) return { problem: `the cuotas between ${prior.sheet.occurred_on} and ${add.paidOn} are not in the ledger` };
    // Where the one it takes the place of stood comes first.
    const places = Array.from({ length: Math.max(0, last - first + 1) }, (_, i) => last - i).sort((a, b) => Number(b === from) - Number(a === from));
    for (const at of places) fits.push(balancesWith(rest, at, add));
  }
  const plan = fits.find((f): f is Plan => !("problem" in f));
  if (!plan) return fits.find((f) => "problem" in f) ?? { problem: "the ledger has no place for it" };
  const sameBalance = lenders && plan.after != null && Math.abs(plan.after - (without?.sheet.credito_restante_uf ?? Infinity)) <= BALANCE_TOLERANCE;
  if (lenders && !sameBalance) return { problem: `the lender states another balance after ${nameOf(without)}` };

  if (without) deletePayments([without]);
  for (const { payment, balance } of plan.shifted) {
    const ids = paymentMovementIds(payment.leg.movement_id);
    db.prepare(`UPDATE loan_payments SET balance_after_minor = ? WHERE movement_id IN (${ids.map(() => "?").join(",")})`).run(loanPaymentMinor(balance, payment.sheet.loan_currency), ...ids);
  }
  if (add && plan.after != null) {
    writePrepaymentRow(loanId, { occurredOn: add.paidOn, amount: add.amount }, {
      fee: 0, split: add.split, balance: sameBalance ? (without?.sheet.credito_restante_uf ?? plan.after) : plan.after, balanceBy: sameBalance ? "lender" : add.balanceAfter == null ? null : "person", simulationId: null,
      ...(without ? { cuota: without.sheet.cuota } : {}),
    });
  }
  return null;
}

/** Where the taking back starts: at `from`, or at a confirmed capital before it in the same run of balances worked out. */
function startOf(payments: readonly LedgerPayment[], from: number): number {
  let start = from;
  for (let i = from - 1; i > 0 && payments[i]?.leg.balance_derived === 1; i -= 1) if (payments[i]?.leg.capital_source === "confirmed") start = i;
  return start;
}

const listsCuota = (r: WaitingLenderReading, sheet: DeptoMortgageSheetRow): boolean =>
  r.payload.history.some((h) => h.status === "paid" && h.total_pesos !== 0 && storedCuotaOf([sheet], h) !== undefined);
const listsPrepayment = (r: WaitingLenderReading, sheet: DeptoMortgageSheetRow): boolean =>
  (r.facts.prepayments ?? []).some((p) => p.paid_on !== undefined && p.amount !== undefined && samePayment({ day: sheet.occurred_on, amount: sheet.pago_clp }, { day: p.paid_on, amount: p.amount }));

/** Puts a prepayment taken from the ledger back among the ones that wait, with what a person or a document said of it. */
function letWait(loanId: number, { sheet, leg, before }: LedgerPayment): void {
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

/** What a person put on a cuota, which a reading does not bring back. */
function personsOwn(loanId: number, { leg, sheet }: LedgerPayment, links: readonly BankLink[]): boolean {
  if (leg.origin === "manual" || links.length > 0) return true;
  const quote = mortgageLenderQuoteForCuota(loanId, numericCuota(sheet.cuota) ?? 0);
  return leg.min_payment !== (quote?.min_uf ?? null) || leg.max_payment !== (quote?.max_uf ?? null);
}

/** Gives a payment written again what a person had put on the first one. */
function restore(was: LedgerPayment, links: readonly BankLink[], now: LedgerPayment): void {
  const { leg: old } = was;
  if (!isPrepayment(was)) {
    const manual = old.origin === "manual";
    const cuota = manual ? old.cuota : now.leg.cuota;
    const legs = db.prepare(`SELECT p.movement_id, p.leg, m.flow_kind FROM loan_payments p JOIN movements m ON m.id = p.movement_id WHERE p.movement_id IN (${paymentMovementIds(now.leg.movement_id).join(",")})`).all() as
      { movement_id: number; leg: "loan" | "property"; flow_kind: string | null }[];
    for (const l of legs) {
      db.prepare(`UPDATE loan_payments SET min_payment_minor = ?, max_payment_minor = ?, parts_difference_reason = ?, origin = ?, cuota = ? WHERE movement_id = ?`).run(
        loanPaymentMinor(old.min_payment, old.loan_currency), loanPaymentMinor(old.max_payment, old.loan_currency), old.parts_difference_reason, old.origin, cuota, l.movement_id
      );
      restateBankRowDocument(l.movement_id, { note: deptoPaymentHumanNote(l.leg, cuota, manual), flowKind: l.flow_kind });
    }
  }
  for (const { fee_minor: fee, ...l } of links) {
    db.prepare(
      `INSERT INTO flow_links (flow_id, portion, piece_seq, kind, counterpart_flow_id, account_id, payment_clp, amortization_clp, depto_cuota, depto_occurred_on, link_source)
       VALUES (@flow_id, @portion, @piece_seq, 'funded_deposit', @deposit, @account_id, @payment_clp, @amortization_clp, @cuota, @on, 'manual')`
    ).run({ ...l, deposit: now.leg.flow_id, cuota: isPrepayment(was) ? now.leg.cuota : old.cuota, on: now.leg.occurred_on });
    if (fee != null) db.prepare(`INSERT INTO flow_parts (flow_id, seq, kind, amount_minor) VALUES (?, 0, 'bank_fee', ?)`).run(l.flow_id, fee);
  }
}

type Taking = { taken: LedgerPayment[]; unapply: WaitingLenderReading[] };

/** What goes back from the payment `from` of the ledger on, but for `without`; or why it cannot. */
function planTaking(loanId: number, payments: readonly LedgerPayment[], from: number, day: string, without: LedgerPayment | null): Taking | { problem: string } {
  const start = startOf(payments, from);
  const taken = payments.slice(start).filter((p) => p.leg.movement_id !== without?.leg.movement_id);
  const firstDay = payments[start]?.sheet.occurred_on ?? day;
  const credits = creditKeysOfLoan(loanId);
  const applied = credits.flatMap((c) => appliedLenderReadings(c.lender, c.credit_number));
  const readings = [...applied, ...credits.flatMap((c) => waitingLenderReadings(c.lender, c.credit_number))];
  const listed = (p: LedgerPayment): boolean => readings.some((r) => (isPrepayment(p) ? listsPrepayment(r, p.sheet) : listsCuota(r, p.sheet)));
  const lost = taken.find((p) => (!isPrepayment(p) || p.leg.origin === "import") && !listed(p));
  if (lost) return { problem: `${nameOf(lost)} is in no document of the lender the app kept, so it cannot be written again` };
  const named = taken.find((p) => paymentMovementIds(p.leg.movement_id).some((id) => movementRecordsNaming(id).some((t) => t !== "loan_payments")));
  if (named) return { problem: `another record names the movement of ${nameOf(named)}` };
  return { taken, unapply: applied.filter((r) => r.balanceOn >= firstDay || taken.some((p) => !isPrepayment(p) && listsCuota(r, p.sheet))) };
}

/** Takes payments out of the ledger: the readings and the prepayments they came from wait again. */
function putBack(loanId: number, { taken, unapply }: Taking, without: LedgerPayment | null): void {
  const waits = taken.filter((p) => isPrepayment(p) && (p.leg.origin === "manual" || p.leg.capital_source != null || p.leg.balance_stated_by === "person"));
  // Before its movement goes: the tie would go with it.
  for (const p of taken) db.prepare(`UPDATE loan_prepayment_ties SET property_movement_id = NULL WHERE property_movement_id = ?`).run(p.leg.movement_id);
  deletePayments(without ? [without, ...taken] : taken);
  for (const { id, payload } of unapply) {
    db.prepare(`UPDATE mortgage_lender_readings SET applied_at = NULL WHERE id = ?`).run(id);
    // Read once: applied again, it would count as a second read of the same difference.
    db.prepare(`DELETE FROM mortgage_lender_balance_reads WHERE loan_account_id = ? AND lender = ? AND read_at = ?`).run(loanId, payload.lender, payload.read_at);
  }
  for (const p of waits) letWait(loanId, p);
}

/** Takes the payments from the change on back and lets them be written again; or says why it cannot. */
function takeBack(loanId: number, day: string | null, without: LedgerPayment | null, add: TypedPrepayment | null): { problem: string } | null {
  const payments = ledgerPayments(loanId);
  const starts = [
    ...(without ? [payments.findIndex((p) => p.leg.movement_id === without.leg.movement_id)] : []),
    ...(day == null ? [] : [payments.findIndex((p) => !isDeptoPieCuota(p.sheet.cuota) && p.sheet.occurred_on >= day)]),
  ].filter((i) => i >= 0);
  const plan = planTaking(loanId, payments, starts.length === 0 ? payments.length : Math.min(...starts), day ?? "", without);
  if ("problem" in plan) return plan;
  const { taken } = plan;
  const links = new Map(taken.map((p) => [p, p.leg.tie_flow_id == null ? personsLinksTo(p) : []]));
  putBack(loanId, plan, without);
  if (add) keepStatedPrepayment(loanId, add);
  applyWaitingLenderReadings();

  const after = ledgerPayments(loanId);
  for (const was of taken) {
    const own = links.get(was) ?? [];
    const now = after.find((p) =>
      isPrepayment(was) ? isPrepayment(p) && samePayment({ day: p.sheet.occurred_on, amount: p.sheet.pago_clp }, { day: was.sheet.occurred_on, amount: was.sheet.pago_clp })
        : p.sheet.occurred_on === was.sheet.occurred_on && numericCuota(p.sheet.cuota) === numericCuota(was.sheet.cuota)
    );
    if (now) restore(was, own, now);
    else if (isPrepayment(was) ? own.length > 0 : personsOwn(loanId, was, own)) {
      throw new InputError(`the payments after the change would wait, and what you entered on ${nameOf(was)} would be lost: give the balance the lender states after the prepayment, or how it split`);
    }
  }
  if (!loanWaitsForItsReadings(loanId) && statedPrepayments(loanId).length > 0) {
    throw new InputError("the ledger cannot take that prepayment: give the balance the lender states after it, or how it split");
  }
  return null;
}

/** Writes `add` in the ledger in the place of `without` (either may be null). The caller holds the transaction: a refusal is thrown half way. */
export function changeLedgerPrepayment(loanId: number, without: LedgerPayment | null, add: TypedPrepayment | null): void {
  const kept = inPlace(loanId, without, add);
  if (!kept) return applyWaitingLenderReadings();
  const taken = takeBack(loanId, add?.paidOn ?? null, without, add);
  if (taken) throw new InputError(`${kept.problem}; and ${taken.problem}`);
}

/** Takes the ledger back to before `day`, for a prepayment of that day which waits; false, with nothing changed, when it cannot go back. */
export function takeLedgerBackTo(loanId: number, day: string): boolean {
  return takeBack(loanId, day, null, null) == null;
}

/**
 * A person's word that a credit is not this loan's: what its lender's readings wrote goes back to them,
 * and they wait for their own loan. The cuotas logged by hand before them stay.
 */
export function detachLenderCredit(loanId: number, credit: LenderCredit): void {
  const payments = ledgerPayments(loanId);
  const from = payments.findIndex((p) => p.leg.origin === "import" && !isDeptoPieCuota(p.sheet.cuota));
  const plan = planTaking(loanId, payments, from < 0 ? payments.length : from, "", null);
  if ("problem" in plan) throw new InputError(plan.problem);
  const own = plan.taken.find((p) => !isPrepayment(p) && (p.leg.origin === "manual" || personsLinksTo(p).length > 0));
  if (own) throw new InputError(`${nameOf(own)} was logged or linked by hand after the lender's first one, and would be lost`);
  putBack(loanId, { ...plan, unapply: appliedLenderReadings(credit.lender, credit.credit_number) }, null);
  // What stays was the person's: the lender's word on its balances goes.
  const said = ledgerPayments(loanId).filter((p) => p.leg.balance_stated_by === "lender");
  markBalanceDerived(said.flatMap((p) => paymentMovementIds(p.leg.movement_id)));
  dropLenderFields(loanId, credit.lender);
  db.prepare(`DELETE FROM mortgage_lender_quotes WHERE loan_account_id = ? AND lender = ? AND credit_number = ?`).run(loanId, credit.lender, credit.credit_number);
  refuseLoanLenderCredit(loanId, credit);
  resolveAppMessages(mortgageBalanceConditionKey(loanId));
  applyWaitingLenderReadings();
}
