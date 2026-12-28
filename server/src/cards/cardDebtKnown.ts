/**
 * Whether what a card owes on a day is known, and why not. Three things leave it unknown: another card may have replaced
 * this one (`cardReplacements.ts`), no document says anything of it (`billingLedger.ts`), or statements are missing —
 * between two on file (`cardStatementGaps.ts`), or since the last one ({@link statementsStopped}). What ends the last is a
 * payment of all it owed, or a person's word that the card was closed ({@link cardOwesNothingFrom}).
 */
import { addCalendarMonths, lateIsRecent } from "nw-tracker-contracts";
import type { CardOwedUnknownDto } from "nw-tracker-contracts/dto/creditCard";
import { addDaysIso } from "nw-tracker-contracts/formats/dates";
import { normalizedInstallmentPurchaseEvents, normalizedPostCloseLines, postCloseNativeAdjustment, sumCcOwed, type CcOwedNative } from "../ccBillingBalances.js";
import { ccLedgerMonthEndIso } from "../ccInstallmentLedgerDb.js";
import { ccOwedOnFileAtYmd } from "../ccOwedOnFile.js";
import { listCcStatementsForAccount } from "../ccStatementsDb.js";
import { isListingSourceKind } from "../ccStatementSourceKind.js";
import { chileCalendarTodayYmd, chileWallClockAt } from "../chileDate.js";
import { db } from "../db.js";
import { dbStateMemo } from "../dbStateMemo.js";
import { roundToCurrency } from "../displayUnits.js";
import { documentLateIsRecent, documentLateOn } from "../documentLateDays.js";
import { cardDebtNeverStated } from "./billingLedger.js";
import { cardClosedMark, cardPaidInFullRows, type CardPaidInFull } from "./cardClosings.js";
import { cardBillingCurrency } from "./cardCurrencies.js";
import { paidAllOwedOn } from "./cardPaidInFull.js";
import { cardPaymentsOnFile } from "./cardPaymentsOnFile.js";
import { openReplacement } from "./cardReplacements.js";
import { cardGapOwedUnknownOn } from "./cardStatementGaps.js";
import { cardStoppedBilling } from "./lifecycle.js";

/** The bank's own reading of the card's line, newest: it states what is used of it, and the cupo check holds the app to it. */
const selectNewestBankReading = db.prepare(
  `SELECT MAX(c.observed_at) AS at FROM cc_bank_cupo_snapshots s JOIN cc_bank_cupo_captures c ON c.id = s.capture_id WHERE s.account_id = ?`
);

export type StatementsStopped = { after: string; first_missing_month: string; last_missing_month: string };

/**
 * The card's statements stopped coming while it still owed: what it owes after the last one is not known, since its
 * charges and payments since are on no document. Null while the next statement can still be reported late (the alarm says
 * so, and the balance walks on from the last bill), while the bank's own reading of the card is that recent, and for a
 * card that owed nothing after its last bill and the payments on file: with nothing owed, no statement is what is
 * expected. The cuotas still to bill at that close count as owed: that they were paid since is on no document either.
 */
export function statementsStopped(accountId: number): StatementsStopped | null {
  return dbStateMemo("card_statements_stopped", accountId, () => {
    const last = lastMonthOnFile(accountId);
    if (last == null) return null;
    const today = chileCalendarTodayYmd();
    const firstMissing = addCalendarMonths(last.month, 1);
    if (last.close >= today || documentLateIsRecent("cc_statement", firstMissing, today)) return null;
    const { at } = selectNewestBankReading.get(accountId) as { at: string | null };
    if (at != null && lateIsRecent(chileWallClockAt(new Date(at)).ymd, today)) return null;
    const owed = owedAfterLastBill(accountId);
    // The month end the last bill is stated at, and the evidence dated after it, leave nothing owed in any currency.
    if (owed != null && Object.entries(owed).every(([c, qty]) => roundToCurrency(qty, c) === 0)) return null;
    let lastMissing = firstMissing;
    for (let m = addCalendarMonths(firstMissing, 1); documentLateOn("cc_statement", m) <= today; m = addCalendarMonths(m, 1)) lastMissing = m;
    return { after: last.close, first_missing_month: firstMissing, last_missing_month: lastMissing };
  });
}

/**
 * Whether the card has an open cycle to show: a lane in its group, «at a glance», payments to come. Not one that stopped
 * billing (`cardStoppedBilling`), nor one whose statements stopped while it owed: its open month, its last bill's payment
 * and the cuotas after it would be drawn as facts. Nor one known to owe nothing since.
 */
export function cardHasOpenCycle(accountId: number): boolean {
  return !cardStoppedBilling(accountId) && statementsStopped(accountId) == null && cardOwesNothingFrom(accountId) == null;
}

/** The latest month on file of the card, a statement's or a listing's. */
function lastMonthOnFile(accountId: number): { close: string; month: string } | null {
  let last: { close: string; month: string } | null = null;
  for (const st of listCcStatementsForAccount(accountId)) {
    if (st.billing_month && (last == null || st.statement_date_iso > last.close)) last = { close: st.statement_date_iso, month: st.billing_month };
  }
  return last;
}

/** What the card owes per currency by its last bill and the evidence dated after it; null when no walk states it. */
function owedAfterLastBill(accountId: number): CcOwedNative | null {
  const last = lastMonthOnFile(accountId);
  if (last == null) return null;
  const today = chileCalendarTodayYmd();
  const end = ccLedgerMonthEndIso(last.month);
  const from = end < today ? end : addDaysIso(today, -1);
  const mark = ccOwedOnFileAtYmd(accountId, from, { strictlyBefore: false });
  if (mark == null) return null;
  const since = postCloseNativeAdjustment(accountId, from, today, { includeInstallmentPurchases: true });
  return sumCcOwed(cardBillingCurrency(accountId), mark.owed, since);
}

/** The charges, payments and plans of the card by their own day. */
const datedEvidence = (accountId: number) => [...normalizedPostCloseLines(accountId), ...normalizedInstallmentPurchaseEvents(accountId)];

/** The days after `day` the card's documents date a charge, a payment or a plan on, of one currency or of any. */
function cardEvidenceDaysAfter(accountId: number, day: string, currency?: string): string[] {
  return datedEvidence(accountId).flatMap((e) => (e.iso > day && e.amount != null && e.amount !== 0 && (currency == null || e.currency === currency) ? [e.iso] : []));
}

/** The close of the card's last statement; a listing's month is none. */
function lastStatementClose(accountId: number): string | null {
  return listCcStatementsForAccount(accountId).filter((st) => !isListingSourceKind(st.source_kind)).map((st) => st.statement_date_iso).sort().at(-1) ?? null;
}

/**
 * The day of the first document that says the card went on after a person's «closed on `closedOn`»: a statement that closed
 * later and bills or states a debt, or a charge, payment or plan dated later, a transfer to the card that no document of
 * it lists included. Null when none does.
 */
export function closingContradictedOn(accountId: number, closedOn: string): string | null {
  const evidence = datedEvidence(accountId);
  const statements = listCcStatementsForAccount(accountId).filter((st) => {
    if (isListingSourceKind(st.source_kind) || st.statement_date_iso <= closedOn) return false;
    const stated = [st.monto_facturado, st.deuda_total].filter((a) => a != null);
    // One that prints no total bills its lines.
    return stated.length > 0 ? stated.some((a) => a !== 0) : evidence.some((e) => e.statement_date === st.statement_date);
  });
  const payments = cardPaymentsOnFile(accountId, null).flatMap((p) => (p.paid_on > closedOn ? [p.paid_on] : []));
  return [...statements.map((st) => st.statement_date_iso), ...cardEvidenceDaysAfter(accountId, closedOn), ...payments].sort()[0] ?? null;
}

/** From when the card is known to owe nothing, and whether only a person's word says so. */
export type CardOwesNothing = { on: string; closed_by_hand: boolean };

/**
 * The first day from which the card is known to owe nothing although no statement closes at zero: the one payment that
 * equals all it owed after its last statement (`cardPaidInFull.ts`), or the day a person said it was closed, while no
 * later document contradicts it ({@link closingContradictedOn}: the document wins). Null otherwise. With a payment the days
 * from the last bill to it are known too: it paid exactly what the bill left owed.
 */
export function cardOwesNothingFrom(accountId: number): CardOwesNothing | null {
  return dbStateMemo("card_owes_nothing_from", accountId, () => {
    if (openReplacement(accountId) != null) return null;
    const mark = cardClosedMark(accountId);
    const closed = mark != null && closingContradictedOn(accountId, mark) == null ? mark : null;
    const paid = paidInFullOn(accountId);
    if (paid == null) return closed == null ? null : { on: closed, closed_by_hand: true };
    return { on: closed != null && closed < paid ? closed : paid, closed_by_hand: false };
  });
}

/** What each currency the card owed after its last statement was settled by, from the payments on file; none unless its statements stopped. */
export function cardPaidInFull(accountId: number): readonly CardPaidInFull[] {
  return dbStateMemo("card_paid_in_full_derived", accountId, () => {
    const close = statementsStopped(accountId) == null ? null : lastStatementClose(accountId);
    if (close == null) return [];
    return Object.entries(owedAfterLastBill(accountId) ?? {})
      .flatMap(([currency, owed]) => {
        // A charge or a payment its documents date after the close: what was owed is not what the statement left.
        const paid_on = cardEvidenceDaysAfter(accountId, close, currency).length > 0 ? null : paidAllOwedOn(accountId, close, currency, roundToCurrency(owed, currency));
        return paid_on == null ? [] : [{ currency, paid_on }];
      })
      .sort((a, b) => a.currency.localeCompare(b.currency));
  });
}

/** The stored payments (`cardClosings.ts`) the payments on file still bear out: one gone or joined by another settles nothing from then on. */
function settledPayments(accountId: number): readonly CardPaidInFull[] {
  const rows = cardPaidInFullRows(accountId);
  if (rows.length === 0) return rows;
  const derived = cardPaidInFull(accountId);
  return rows.filter((r) => derived.some((d) => d.currency === r.currency && d.paid_on === r.paid_on));
}

/**
 * The day the last of what the card owed was paid, by the payments its documents do not list and those they do; null while
 * something owed in any currency has no payment.
 */
function paidInFullOn(accountId: number): string | null {
  const rows = settledPayments(accountId);
  if (rows.length === 0) return null;
  const owed = owedAfterLastBill(accountId) ?? {};
  if (Object.entries(owed).some(([c, qty]) => roundToCurrency(qty, c) !== 0 && !rows.some((r) => r.currency === c))) return null;
  const close = lastStatementClose(accountId)!;
  return [...rows.map((r) => r.paid_on), ...cardEvidenceDaysAfter(accountId, close)].sort().at(-1)!;
}

/** Whether the card is known to owe nothing on `ymd` ({@link cardOwesNothingFrom}). */
export function cardOwesNothingOn(accountId: number, ymd: string): boolean {
  const nothing = cardOwesNothingFrom(accountId);
  return nothing != null && ymd >= nothing.on;
}

/** `owed` on `ymd`, less what is known to have been settled by then ({@link cardOwesNothingFrom}). */
export function owedLessSettled(accountId: number, ymd: string, owed: CcOwedNative): CcOwedNative {
  const nothing = cardOwesNothingFrom(accountId);
  if (nothing == null) return owed;
  const settled = (c: string): boolean =>
    ymd >= nothing.on || (!nothing.closed_by_hand && settledPayments(accountId).some((r) => r.currency === c && r.paid_on <= ymd));
  return Object.fromEntries(Object.entries(owed).map(([c, qty]) => [c, settled(c) ? 0 : qty]));
}

/** Whether what the card owes on `ymd` is not known. */
export function cardOwedUnknownOn(accountId: number, ymd: string): boolean {
  return cardOwedUnknownWhy(accountId, ymd) != null;
}

/** Why what the card owes on `ymd` is not known, and the last day it was (a card with no statement has none); null when it is known. */
export function cardOwedUnknownWhy(accountId: number, ymd: string): CardOwedUnknownDto | null {
  const open = openReplacement(accountId);
  if (open != null && ymd > open.known_through) return { after: open.known_through, newer_last4: open.newer_last4 };
  if (cardDebtNeverStated(accountId)) return { no_statement: true };
  const nothing = cardOwesNothingFrom(accountId);
  if (nothing != null && ymd >= nothing.on) return null;
  const gap = cardGapOwedUnknownOn(accountId, ymd);
  if (gap) return { after: addDaysIso(gap.from_day, -1), first_missing_month: gap.first_missing_month, last_missing_month: gap.last_missing_month };
  if (nothing?.closed_by_hand === false) return null;
  const stopped = statementsStopped(accountId);
  return stopped != null && ymd > stopped.after ? { ...stopped } : null;
}

/** The last day what the card owes is known, when from there on it is not; null for a card whose debt is known today. */
export function cardDebtKnownThrough(accountId: number): string | null {
  const open = openReplacement(accountId);
  if (open != null) return open.known_through;
  return cardOwesNothingFrom(accountId) == null ? (statementsStopped(accountId)?.after ?? null) : null;
}

/** The days after the card's last bill what it owes is not known: through today, or through the eve of the day a person said it was closed. */
export function cardDebtUnknownSince(accountId: number): { from: string; to: string } | null {
  const nothing = cardOwesNothingFrom(accountId);
  const through = nothing?.closed_by_hand ? (statementsStopped(accountId)?.after ?? null) : cardDebtKnownThrough(accountId);
  if (through == null) return null;
  const span = { from: addDaysIso(through, 1), to: nothing == null ? chileCalendarTodayYmd() : addDaysIso(nothing.on, -1) };
  return span.from <= span.to ? span : null;
}

/**
 * The first billing month no document of the card answers for, when none is to come: its open month and the months after it
 * are only its plans' schedule carried on. Null while the card may still bill.
 */
export function cardMonthsEndBefore(accountId: number): string | null {
  const stopped = statementsStopped(accountId);
  if (stopped != null) return stopped.first_missing_month;
  const last = cardOwesNothingFrom(accountId) == null ? null : lastMonthOnFile(accountId);
  return last == null ? null : addCalendarMonths(last.month, 1);
}
