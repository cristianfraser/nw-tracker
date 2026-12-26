/**
 * UF-timing reminder for the mortgage cuota of a variable payment, paid with a credit card.
 *
 * The cuota is payable from its own day of the cycle month (`loan.cuota_day`, the 11th in the examples
 * here) through the day before the next one's, denominated in UF and charged to CLP at the UF of the pay date. UF normally rises daily, so
 * paying on the 11th is cheapest. In months where UF is flat or falling it is better to wait:
 * past the CC cierre so the charge lands on the NEXT facturación (a month of float) at the
 * same-or-lower UF — and, if UF keeps falling into the next publication window, later still.
 * The cierre and the first day of the next cycle are the bank's (`closeDateForBillingMonth`,
 * `nextPeriodStartIsoForBillingMonth`). The config's 21→20 cycle had put them on the 20th and
 * the 21st, while ·3333 closes between the 22nd and the 26th: a charge paid «after the cierre» on
 * those days still landed on the current facturación.
 *
 * This module produces the state a global toast renders. Missing FUTURE UF is a legitimate
 * "BCentral has not published it yet" state (the daily UF horizon is ~the 9th of the next month),
 * so it hides with a reason rather than throwing — and that self-gates the toast to appear only
 * once the post-cierre UF is known (~days 9–10), i.e. just before the 11th.
 */
import { db } from "./db.js";
import { isLoanLenderMerchant, mortgageLenderMerchantSqlPrefilter } from "./expenseDepositLinks.js";
import { findLines } from "./cards/purchases.js";
import { nextPeriodStartIsoForBillingMonth } from "./cards/facturacion.js";
import { billingMonthContainingPurchase, closeDateForBillingMonth } from "./cards/facturacion.js";
import { mortgageCuotaCycleOf, mortgageCuotaWindow } from "./mortgageCuotaDay.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { storedPairRatesInRange } from "./rates.js";
import { propertyLoanPairs } from "./accountRoles.js";
import { deptoLedgerForLoan } from "./deptoLedgerFromMovements.js";
import { loanTerms } from "./loanTerms.js";
import { numericCuota } from "./mortgagePaymentCompute.js";
import { ledgerBalanceOwed } from "./mortgageScenarioPayments.js";
import { supersededTargetLast4 } from "./cards/lifecycle.js";
import { resolveMasterAccountIdForCardLast4 } from "./cards/config.js";
import { addCalendarMonths } from "nw-tracker-contracts";


export type MortgageUfReminderMode = "wait" | "pay_today";

export type MortgageUfReminderHiddenReason =
  | "no_cc_mortgage_line"
  | "already_paid"
  | "uf_unavailable"
  | "not_qualified"
  /** This deployment shows no reminder (`showsMortgageUfReminder`: the demo). */
  | "off_here";

export type MortgageUfReminderPayload = {
  show: boolean;
  mode: MortgageUfReminderMode | null;
  reason: MortgageUfReminderHiddenReason | null;
  /** Cycle month (YYYY-MM) whose cuota is being evaluated. */
  cycle_month: string | null;
  /** Payable window: the cuota's day of the cycle month … the day before the next one's. */
  window_start: string | null;
  window_end: string | null;
  /** Cierre of the facturación a payment on the window's first day lands on (the bank's close evidence). */
  cierre_iso: string | null;
  /**
   * First date whose charge rolls to the next facturación: the next cycle's first day — the
   * cierre itself on Santander, whose next cycle starts on the close day; the day after on BCI.
   */
  pay_after_iso: string | null;
  /** Facturación the delayed (post-cierre) charge lands on. */
  next_billing_month: string | null;
  /** UF at the earliest still-payable date (today, or window_start if the window hasn't opened). */
  uf_now: number | null;
  /** UF at the recommended pay date. */
  uf_best: number | null;
  /** Recommended pay date (latest UF-minimizing date in the payable window). */
  best_pay_date: string | null;
  /** True when the best date is the last date UF is published for — a later date may still be cheaper. */
  horizon_limited: boolean;
  card_last4: string | null;
};

export type MortgageUfReminderDecisionInput = {
  today_ymd: string;
  window_start: string;
  window_end: string;
  cierre_iso: string;
  pay_after_iso: string;
  next_billing_month: string;
  cycle_month: string;
  card_last4: string | null;
  /** Whether the cuota for this cycle is already logged. */
  paid: boolean;
  /** Exact-date UF rows within [window_start, window_end]. */
  ufByYmd: ReadonlyMap<string, number>;
};

function hidden(
  reason: MortgageUfReminderHiddenReason,
  input: MortgageUfReminderDecisionInput
): MortgageUfReminderPayload {
  return {
    show: false,
    mode: null,
    reason,
    cycle_month: input.cycle_month,
    window_start: input.window_start,
    window_end: input.window_end,
    cierre_iso: input.cierre_iso,
    pay_after_iso: input.pay_after_iso,
    next_billing_month: input.next_billing_month,
    uf_now: null,
    uf_best: null,
    best_pay_date: null,
    horizon_limited: false,
    card_last4: input.card_last4,
  };
}

/** The toast's payload where the deployment shows none: hidden, nothing evaluated. */
export function mortgageUfReminderOff(): MortgageUfReminderPayload {
  return {
    show: false,
    mode: null,
    reason: "off_here",
    cycle_month: null,
    window_start: null,
    window_end: null,
    cierre_iso: null,
    pay_after_iso: null,
    next_billing_month: null,
    uf_now: null,
    uf_best: null,
    best_pay_date: null,
    horizon_limited: false,
    card_last4: null,
  };
}

/**
 * Pure decision: given the payable window, cierre dates, paid state, and the exact-date UF map,
 * decide whether/what to remind. Split from the DB assembler so the full matrix is testable.
 */
export function decideMortgageUfReminder(
  input: MortgageUfReminderDecisionInput
): MortgageUfReminderPayload {
  if (input.paid) return hidden("already_paid", input);

  const ufAtWindowStart = input.ufByYmd.get(input.window_start);
  const ufAfterCierre = input.ufByYmd.get(input.pay_after_iso);
  if (
    ufAtWindowStart == null ||
    ufAfterCierre == null ||
    !Number.isFinite(ufAtWindowStart) ||
    !Number.isFinite(ufAfterCierre)
  ) {
    // Future post-cierre UF not published yet (day-9 SBIF publication cycle) → not a data error.
    return hidden("uf_unavailable", input);
  }

  // Qualify the month: delaying past the cierre must be at least as cheap as the standard
  // payment on the window's first day. A rising month (uf_after > uf_start) → pay normally, nothing to remind.
  if (!(ufAfterCierre <= ufAtWindowStart)) return hidden("not_qualified", input);

  // Recommend the UF-minimizing date over the still-payable window; latest on ties (max float,
  // and keeps the option open should the next publication window come in even lower).
  const start = input.today_ymd > input.window_start ? input.today_ymd : input.window_start;
  const ufNow = input.ufByYmd.get(start);
  if (ufNow == null || !Number.isFinite(ufNow)) return hidden("uf_unavailable", input);

  let bestDate: string | null = null;
  let bestUf = Infinity;
  let lastKnownDate: string | null = null;
  for (const [d, uf] of [...input.ufByYmd.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    if (d < start || d > input.window_end || !Number.isFinite(uf)) continue;
    lastKnownDate = d;
    if (uf <= bestUf) {
      bestUf = uf;
      bestDate = d;
    }
  }
  if (bestDate == null) return hidden("uf_unavailable", input);

  const horizon_limited = lastKnownDate != null && lastKnownDate < input.window_end && bestDate === lastKnownDate;
  const mode: MortgageUfReminderMode = input.today_ymd < bestDate ? "wait" : "pay_today";

  return {
    show: true,
    mode,
    reason: null,
    cycle_month: input.cycle_month,
    window_start: input.window_start,
    window_end: input.window_end,
    cierre_iso: input.cierre_iso,
    pay_after_iso: input.pay_after_iso,
    next_billing_month: input.next_billing_month,
    uf_now: ufNow,
    uf_best: bestUf,
    best_pay_date: bestDate,
    horizon_limited,
    card_last4: input.card_last4,
  };
}

/**
 * Resolve the operational CC master that pays the loan, from the statement lines that name its
 * own lender (its `lender_pattern` rows).
 */
function resolveMortgageCcMasterId(loanAccountId: number): number | null {
  // SQL prefilter is a safe superset of `isLoanLenderMerchant` (its patterns are all
  // ASCII substrings; the normalizer only trims/collapses/uppercases). Newest statement first
  // (id order tracks import recency; statement_date is DD/MM/YYYY, unsafe to sort as text).
  const rows = findLines({ merchantSql: mortgageLenderMerchantSqlPrefilter, order: "newest_statement", limit: 25 });

  let masterId: number | null = null;
  for (const r of rows) {
    if (isLoanLenderMerchant(r.merchant, loanAccountId)) {
      masterId = r.account_id;
      break;
    }
  }
  if (masterId == null) return null;

  // Follow superseded → operational master (bounded; no redirect cycles expected).
  for (let i = 0; i < 4; i++) {
    const target = supersededTargetLast4(masterId);
    if (!target) break;
    const next = resolveMasterAccountIdForCardLast4(target);
    if (next == null || next === masterId) break;
    masterId = next;
  }
  return masterId;
}

function cardLast4ForAccount(accountId: number): string | null {
  const row = db
    .prepare(`SELECT card_last4 FROM credit_card_account_config WHERE account_id = ?`)
    .get(accountId) as { card_last4: string | null } | undefined;
  const l4 = String(row?.card_last4 ?? "").trim();
  return l4 || null;
}

/** True if a regular (numeric-cuota) payment of the loan is logged with occurred_on in [from, to]. */
function mortgagePaidInWindow(fromYmd: string, toYmd: string, loanAccountId: number): boolean {
  const rows = db
    .prepare(
      `SELECT p.cuota AS cuota
       FROM loan_payments p
       JOIN movements m ON m.id = p.movement_id
       WHERE p.leg = 'loan' AND m.occurred_on >= ? AND m.occurred_on <= ? AND p.loan_account_id = ?`
    )
    .all(fromYmd, toYmd, loanAccountId) as { cuota: string }[];
  // Prepagos / pie are capital events, not the scheduled cuota — exclude via numericCuota.
  return rows.some((r) => numericCuota(r.cuota) != null);
}

/** The toast's state: the first loan with something to remind, else why the first one has nothing (todayYmd injectable for tests). */
export function buildMortgageUfReminder(todayYmd: string = chileCalendarTodayYmd()): MortgageUfReminderPayload {
  const each = propertyLoanPairs().flatMap((p) => (p.loanAccountId == null ? [] : [mortgageUfReminderOfLoan(todayYmd, p.loanAccountId)]));
  return each.find((r) => r.show) ?? each[0] ?? { ...mortgageUfReminderOff(), reason: "no_cc_mortgage_line" };
}

/** One loan's reminder, from its own cuota day, its lender's card lines and its payments; none for a fixed payment, a loan paid off, or while its type or day is not stated. */
export function mortgageUfReminderOfLoan(todayYmd: string, loanAccountId: number): MortgageUfReminderPayload {
  const masterId = resolveMortgageCcMasterId(loanAccountId);
  const emptyWindow = {
    today_ymd: todayYmd,
    window_start: "",
    window_end: "",
    cierre_iso: "",
    pay_after_iso: "",
    next_billing_month: "",
    cycle_month: "",
    card_last4: null,
    paid: false,
    ufByYmd: new Map<string, number>(),
  } satisfies MortgageUfReminderDecisionInput;
  if (masterId == null) return hidden("no_cc_mortgage_line", emptyWindow);
  const { payment_type, cuota_day: cuotaDay } = loanTerms(loanAccountId);
  if (payment_type !== "variable" || cuotaDay == null) return hidden("not_qualified", emptyWindow);
  // The reminder times a payment by the UF's daily move: a loan stated in another currency has no such day to pick.
  const stated = db
    .prepare(`SELECT DISTINCT loan_currency FROM loan_payments WHERE loan_account_id = ?`)
    .all(loanAccountId) as { loan_currency: string }[];
  if (stated.some((r) => r.loan_currency !== "uf")) return hidden("not_qualified", emptyWindow); // convention-ok: this reminder is about the UF itself

  if (ledgerBalanceOwed(deptoLedgerForLoan(loanAccountId)) === 0) return hidden("already_paid", emptyWindow);

  const card_last4 = cardLast4ForAccount(masterId);

  const windowFor = (cycleMonth: string) => {
    const w = mortgageCuotaWindow(cycleMonth, cuotaDay);
    return { window_start: w.start, window_end: w.end };
  };

  // Active cycle = this month if today is on/after the cuota's day, else last month. If it's already
  // paid, look ahead one cycle so the day-9/10 heads-up for next month's cuota can show.
  const baseCycle = mortgageCuotaCycleOf(todayYmd, cuotaDay);
  const baseWindow = windowFor(baseCycle);
  const basePaid = mortgagePaidInWindow(baseWindow.window_start, baseWindow.window_end, loanAccountId);

  const cycle_month = basePaid ? addCalendarMonths(baseCycle, 1) : baseCycle;
  const { window_start, window_end } = basePaid ? windowFor(cycle_month) : baseWindow;
  const paid = basePaid ? mortgagePaidInWindow(window_start, window_end, loanAccountId) : basePaid;

  const bm = billingMonthContainingPurchase(masterId, window_start);
  const cierre_iso = closeDateForBillingMonth(masterId, bm).close_iso;
  const pay_after_iso = nextPeriodStartIsoForBillingMonth(masterId, bm).iso;
  const next_billing_month = billingMonthContainingPurchase(masterId, pay_after_iso);

  const ufByYmd = storedPairRatesInRange("uf", "clp", window_start, window_end);

  return decideMortgageUfReminder({
    today_ymd: todayYmd,
    window_start,
    window_end,
    cierre_iso,
    pay_after_iso,
    next_billing_month,
    cycle_month,
    card_last4,
    paid,
    ufByYmd,
  });
}
