/**
 * Whether what a card owes on a day is known, and why not. Three things leave it unknown: another card may have replaced
 * this one (`cardReplacements.ts`), no document says anything of it (`billingLedger.ts`), or statements are missing —
 * between two on file (`cardStatementGaps.ts`), or since the last one ({@link statementsStopped}).
 */
import { addCalendarMonths, lateIsRecent } from "nw-tracker-contracts";
import type { CardOwedUnknownDto } from "nw-tracker-contracts/dto/creditCard";
import { addDaysIso } from "nw-tracker-contracts/formats/dates";
import { postCloseNativeAdjustment, sumCcOwed } from "../ccBillingBalances.js";
import { ccLedgerMonthEndIso } from "../ccInstallmentLedgerDb.js";
import { ccOwedOnFileAtYmd } from "../ccOwedOnFile.js";
import { listCcStatementsForAccount } from "../ccStatementsDb.js";
import { chileCalendarTodayYmd, chileWallClockAt } from "../chileDate.js";
import { db } from "../db.js";
import { dbStateMemo } from "../dbStateMemo.js";
import { roundToCurrency } from "../displayUnits.js";
import { documentLateIsRecent, documentLateOn } from "../documentLateDays.js";
import { cardDebtNeverStated } from "./billingLedger.js";
import { cardBillingCurrency } from "./cardCurrencies.js";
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
    let last: { close: string; month: string } | null = null;
    for (const st of listCcStatementsForAccount(accountId)) {
      if (st.billing_month && (last == null || st.statement_date_iso > last.close)) last = { close: st.statement_date_iso, month: st.billing_month };
    }
    if (last == null) return null;
    const today = chileCalendarTodayYmd();
    const firstMissing = addCalendarMonths(last.month, 1);
    if (last.close >= today || documentLateIsRecent("cc_statement", firstMissing, today)) return null;
    const { at } = selectNewestBankReading.get(accountId) as { at: string | null };
    if (at != null && lateIsRecent(chileWallClockAt(new Date(at)).ymd, today)) return null;
    if (owedNothingAfter(accountId, last.month, today)) return null;
    let lastMissing = firstMissing;
    for (let m = addCalendarMonths(firstMissing, 1); documentLateOn("cc_statement", m) <= today; m = addCalendarMonths(m, 1)) lastMissing = m;
    return { after: last.close, first_missing_month: firstMissing, last_missing_month: lastMissing };
  });
}

/**
 * Whether the card has an open cycle to show: a lane in its group, «at a glance», payments to come. Not one that stopped
 * billing (`cardStoppedBilling`), nor one whose statements stopped while it owed: its open month, its last bill's payment
 * and the cuotas after it would be drawn as facts.
 */
export function cardHasOpenCycle(accountId: number): boolean {
  return !cardStoppedBilling(accountId) && statementsStopped(accountId) == null;
}

/** Whether the month end the last bill is stated at, and the evidence dated after it, leave nothing owed in any currency. */
function owedNothingAfter(accountId: number, lastMonth: string, today: string): boolean {
  const end = ccLedgerMonthEndIso(lastMonth);
  const from = end < today ? end : addDaysIso(today, -1);
  const mark = ccOwedOnFileAtYmd(accountId, from, { strictlyBefore: false });
  if (mark == null) return false;
  const since = postCloseNativeAdjustment(accountId, from, today, { includeInstallmentPurchases: true });
  return Object.entries(sumCcOwed(cardBillingCurrency(accountId), mark.owed, since)).every(([c, qty]) => roundToCurrency(qty, c) === 0);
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
  const gap = cardGapOwedUnknownOn(accountId, ymd);
  if (gap) return { after: addDaysIso(gap.from_day, -1), first_missing_month: gap.first_missing_month, last_missing_month: gap.last_missing_month };
  const stopped = statementsStopped(accountId);
  return stopped != null && ymd > stopped.after ? { ...stopped } : null;
}

/** The last day what the card owes is known, when from there on it is not; null for a card whose debt is known today. */
export function cardDebtKnownThrough(accountId: number): string | null {
  const open = openReplacement(accountId);
  if (open != null) return open.known_through;
  return statementsStopped(accountId)?.after ?? null;
}
