import { prepaidPlanIds } from "./ccPlanPrepaymentsRead.js";
import { historyTierMemo } from "./cacheRegistry.js";
import {
  installmentPurchaseLedgerDedupeKey,
  feedCreatedPlanIds,
  ledgerPlanCuotas,
  ledgerPlans,
  planCount,
  oneShotCreditLines,
  purchaseFirstDueYm,
  type LedgerPlan,
  type LedgerPlanCuota,
} from "./cards/purchases.js";
import { sortActivePurchases, sortCuotaLinesInActiveOrder } from "./ccActivePurchaseOrder.js";
import { withActivePurchaseBars } from "./ccActivePurchaseBars.js";
import {
  computeCuotaRetirements,
  streamFacturadoByCloseIso,
  listStreamPaymentEventsForAccount,
} from "./ccCuotaRetirement.js";
import { derivedPayByIso, normalizeTransactionDateIso } from "./ccInstallmentPayBy.js";
import { ccCuotaSplitForAccount, ccDerivedPayByRuleForAccount } from "./ccIssuerForAccount.js";
import type { CcCuotaSplit } from "./ccIssuers.js";
import { cardPlansKnownIn, openReplacement } from "./cards/cardReplacements.js";
import { paymentStatementMonthYm, statementPeriodMonthFromParsedRow } from "./cards/statementMonth.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { listCcStatementsForAccount } from "./ccStatementsDb.js";
import { isStatementSourceKind } from "./ccStatementSourceKind.js";
import { billingMonthContainingPurchase, billingMonthForLedgerPurchase, closeDateForBillingMonth } from "./cards/facturacion.js";
import { isInstallmentContractSummaryMerchant } from "./ccInstallmentLineDedupe.js";
import {
  calendarMonthsAfterPurchase,
  isNotaDeCreditoMerchant,
  NOTA_DE_CREDITO_MATCH_MIN_CLP,
  NOTA_DE_CREDITO_MAX_CALENDAR_MONTHS_AFTER_PURCHASE,
} from "./cards/notaDeCredito.js";
import type {
  CcCuotaProgress,
  CcCuotaProgressCuota,
  CcInstallmentCalendarMonthRow,
  CcInstallmentMonthBreakdown,
  CcInstallmentMonthRow,
  CcInstallmentPurchaseComputed,
} from "./cards/planTypes.js";
import {
  ccPurchaseSourceLegacyFromOrigin,
  dataOriginFromCcPurchaseSource,
} from "./dataOrigin.js";
import {
  ccInstallmentInterestBillingEvents,
  ccInstallmentInterestForAccount,
  ccInstallmentPrintedPrincipalByPlan,
} from "./ccInstallmentInterest.js";
import { addCalendarMonths, parseYearMonth } from "nw-tracker-contracts";
import { cardBillingCurrency, cardNonFramePlanCurrencies, cardPlanCurrencies } from "./cards/cardCurrencies.js";
import { planStreamAmountInFrame, planStreamPartsInFrame } from "./cards/planStreamFrame.js";
import { currencyMinorDigits, roundToCurrency, sumStoredIn } from "./displayUnits.js";
import { pesoScaledCardThreshold } from "./cards/planScale.js";
import { splitPrincipalIntoCuotaAmounts } from "./cards/cuotaSplit.js";
export { splitPrincipalIntoCuotaAmounts } from "./cards/cuotaSplit.js";
import { sameCoin } from "./matching/money.js";
import { yearMonthNumbers } from "./requireAt.js";

type PurchaseRow = LedgerPlan;

export type PaymentRow = LedgerPlanCuota;

export function ccLedgerMonthEndIso(ym: string): string {
  const p = parseYearMonth(ym);
  if (!p) return `${ym}-28`;
  const [ys, ms] = yearMonthNumbers(p, "ccLedgerMonthEndIso");
  const last = new Date(Date.UTC(ys, ms, 0));
  const dd = String(last.getUTCDate()).padStart(2, "0");
  return `${ys}-${String(ms).padStart(2, "0")}-${dd}`;
}

function ymCompare(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/**
 * The current month on the Chile clock. It used to be the UTC month, which turns at 21:00 Chile
 * on a month's last day — inside the nightly run.
 */
function currentCalendarYm(): string {
  return chileCalendarTodayYmd().slice(0, 7);
}

/** Every calendar month from `minYm` through `maxYm` inclusive (YYYY-MM). */
function expandYearMonthsInclusive(minYm: string, maxYm: string): string[] {
  const out: string[] = [];
  let cur = minYm;
  for (let guard = 0; guard < 600 && ymCompare(cur, maxYm) <= 0; guard++) {
    out.push(cur);
    cur = addCalendarMonths(cur, 1);
  }
  return out;
}

function paymentBillingMonth(p: PaymentRow): string | null {
  return paymentStatementMonthYm(p);
}

/** Pay-by date (YYYY-MM-DD) of the highest-index installment payment row (final cuota when indexed). */
export function lastInstallmentPaymentPayByYmd(payList: PaymentRow[]): string | null {
  let bestCuota = 0;
  let bestYmd: string | null = null;
  for (const p of payList) {
    const cuota = p.cuota_current ?? 0;
    if (cuota <= 0) continue;
    const ymd = normalizeTransactionDateIso(p.pay_by_date);
    if (!ymd) continue;
    if (cuota > bestCuota) {
      bestCuota = cuota;
      bestYmd = ymd;
    } else if (cuota === bestCuota && bestYmd != null && ymd > bestYmd) {
      bestYmd = ymd;
    }
  }
  if (bestYmd != null) return bestYmd;
  for (const p of payList) {
    const ymd = normalizeTransactionDateIso(p.pay_by_date);
    if (ymd && (bestYmd == null || ymd > bestYmd)) bestYmd = ymd;
  }
  return bestYmd;
}

/**
 * Active purchases table: keep a fully settled contract visible until the day its final
 * cuota is actually paid — the facturación's real payment date when evidence exists
 * (`finalCuotaRetiredOnYmd`), else the final cuota's `PAGAR HASTA` (pay-by) date — then
 * drop it to completed. On that date the money has left the account and the contract is
 * genuinely closed, so completion is a property of the data already in the DB
 * (independent of when the next statement is imported).
 */
export function installmentPurchaseShowsActive(
  summary: {
    remaining_installments: number;
    remaining_principal: number;
    installments_paid: number;
    installment_count: number;
  },
  payList: PaymentRow[],
  todayYmd: string,
  finalCuotaRetiredOnYmd?: string | null
): boolean {
  if (summary.remaining_installments > 0 || summary.remaining_principal > 0) return true;
  if (summary.installments_paid < summary.installment_count) return false;
  const settledYmd = finalCuotaRetiredOnYmd ?? lastInstallmentPaymentPayByYmd(payList);
  if (settledYmd == null) return false;
  return todayYmd < settledYmd;
}

/** Billing month (YYYY-MM) of the highest-index installment payment row (final cuota when indexed). */
export function finalInstallmentPaymentBillingMonth(payList: PaymentRow[]): string | null {
  let bestCuota = 0;
  let bestYm: string | null = null;
  for (const p of payList) {
    const cuota = p.cuota_current ?? 0;
    if (cuota <= 0) continue;
    const ym = paymentStatementMonthYm(p);
    if (!ym) continue;
    if (cuota > bestCuota || (cuota === bestCuota && bestYm != null && ym > bestYm)) {
      bestCuota = cuota;
      bestYm = ym;
    }
  }
  return bestYm;
}

/** PDF rows with an explicit cuota index (excludes resumen «03 CUOTAS COMERC» sin índice). */
function installmentProgressPayments(payList: PaymentRow[]): PaymentRow[] {
  return payList.filter((p) => p.cuota_current != null && p.cuota_current > 0);
}

function indexedInstallmentPaymentStatements(payList: PaymentRow[]) {
  return installmentProgressPayments(payList).map((p) => ({
    pay_by_date: p.pay_by_date,
    statement_date: p.statement_date,
    source_pdf: p.source_pdf,
    cuota_current: p.cuota_current,
    amount: p.amount,
  }));
}

/**
 * The plan cuota by cuota for the purchase's progress bar: one entry per index 1..N. A cuota a
 * statement printed carries that statement's month, close and pay-by; the rest take the schedule's
 * month. A cuota a statement billed (printed, or within the schedule's billed count
 * `installmentsPaid`) is `paid` once its facturación is paid (`facturacionPaid`: the real payment
 * date when the evidence has one, else the pay-by — the clock that moves a purchase to completed),
 * `billed` until then; everything else `pending`. Two rows for one index must agree on the amount
 * (a duplicate statement copy) — a differing twin, or an index above N, is bad data and throws.
 */
export function cuotaProgressForPurchase(
  plan: { installmentCount: number; firstDueYm: string; cuotaAmounts: number[]; installmentsPaid: number; currency: string },
  payList: PaymentRow[],
  facturacionPaid: (billingMonth: string, payByIso: string | null) => boolean
): CcCuotaProgress {
  const n = plan.installmentCount;
  const byIndex = new Map<number, PaymentRow>();
  for (const p of installmentProgressPayments(payList)) {
    const k = p.cuota_current!;
    if (k > n) {
      throw new Error(`cuotaProgressForPurchase: purchase ${p.purchase_id} prints cuota ${k} of a ${n}-cuota plan`);
    }
    const prev = byIndex.get(k);
    if (prev && prev.amount !== p.amount) {
      throw new Error(
        `cuotaProgressForPurchase: purchase ${p.purchase_id} prints cuota ${k} twice with different amounts (${prev.amount} vs ${p.amount})`
      );
    }
    if (!prev) byIndex.set(k, p);
  }
  const cuotas: CcCuotaProgressCuota[] = [];
  let paidSum = 0;
  let billedSum = 0;
  let pendingSum = 0;
  let paid_count = 0;
  for (let i = 1; i <= n; i++) {
    const row = byIndex.get(i);
    const cuotaAmount = row?.amount ?? plan.cuotaAmounts[i - 1] ?? 0;
    const billing_month = (row ? paymentBillingMonth(row) : null) ?? installmentDueYm(plan.firstDueYm, i - 1);
    const pay_by_date = row ? normalizeTransactionDateIso(row.pay_by_date) : null;
    const status: CcCuotaProgressCuota["status"] =
      row || i <= plan.installmentsPaid
        ? facturacionPaid(billing_month, pay_by_date)
          ? "paid"
          : "billed"
        : "pending";
    if (status === "paid") {
      paidSum += cuotaAmount;
      paid_count += 1;
    } else if (status === "billed") billedSum += cuotaAmount;
    else pendingSum += cuotaAmount;
    cuotas.push({
      index: i,
      billing_month,
      pay_by_date,
      statement_date: row ? normalizeTransactionDateIso(row.statement_date) : null,
      amount: cuotaAmount,
      status,
    });
  }
  const r = (x: number) => roundToCurrency(x, plan.currency);
  return {
    total: r(paidSum + billedSum + pendingSum),
    paid: r(paidSum),
    billed: r(billedSum),
    pending: r(pendingSum),
    paid_count,
    cuotas,
  };
}

/**
 * Whether billed cuotas summing to `sum` pay the plan's principal, to the coin: its total, or the
 * principal its statements print (`printedPrincipal`, the amount every cuota line of the plan states
 * — a 00/N row stores it too): a plan's stored total can be a coin off the principal printed
 * beside its cuotas, and the issuer's cuotas sum to the printed one. A plan with interest bills more
 * than its principal by design; it is settled by its cuota N (`ledgerInstallmentsPaid`), never by a
 * sum.
 */
function cuotasPayPrincipal(sum: number, pr: PurchaseRow, printedPrincipal: number | null): boolean {
  if (sameCoin(sum, pr.total_amount, pr.currency)) return true;
  return printedPrincipal != null && sameCoin(sum, printedPrincipal, pr.currency);
}

/**
 * An unindexed row (a «03 CUOTAS COMERC» summary, no cuota number) IS the plan's cuota N when it
 * completes the contract: the indexed cuotas reach N − 1 and it is on or after their latest
 * statement — whatever its amount. It is the bank's own last line for the purchase (the ledger merge
 * already matched it to the plan), and its amount says nothing more: an interest plan's last cuota
 * carries interest (its cuotas never sum to the principal), and a plan's stored total can be a coin
 * off the principal its cuotas were split from (or its statements print none). Matching its amount
 * against the principal left such a plan at N − 1 for good — a phantom last cuota in «deuda en
 * cuotas», scheduled in the past. A «00/N» preamble comes before cuota 1 and bills nothing.
 */
function unindexedPaymentCompletesContract(
  p: PaymentRow,
  payList: PaymentRow[],
  installmentCount: number,
  referenceYm: string
): boolean {
  if (p.cuota_current != null && p.cuota_current > 0) return false;
  const stmtYm = paymentBillingMonth(p);
  if (!stmtYm || ymCompare(stmtYm, referenceYm) > 0) return false;

  const indexed = installmentProgressPayments(payList);
  if (indexed.length === 0) return false;

  const maxCuota = Math.max(...indexed.map((row) => row.cuota_current!));
  if (maxCuota < installmentCount - 1) return false;

  let maxIndexedStmtYm: string | null = null;
  for (const row of indexed) {
    const ym = paymentBillingMonth(row);
    if (ym && (maxIndexedStmtYm == null || ymCompare(ym, maxIndexedStmtYm) > 0)) {
      maxIndexedStmtYm = ym;
    }
  }
  return maxIndexedStmtYm == null || ymCompare(stmtYm, maxIndexedStmtYm) >= 0;
}

/**
 * Installments settled through prior statements (PAGADAS): the highest cuota number billed through
 * the reference month. The plan is settled (all N) when its cuota N is billed, when an unindexed
 * summary row completes the contract ({@link unindexedPaymentCompletesContract}), or when its billed
 * cuotas pay its principal exactly ({@link cuotasPayPrincipal}) — never within a band, which settled a
 * plan whose last cuota is small a cuota early.
 * `printedPrincipal`: the principal the plan's statements print (`ccInstallmentPrintedPrincipalByPlan`),
 * null when none does.
 */
export function ledgerInstallmentsPaid(
  pr: PurchaseRow,
  payList: PaymentRow[],
  referenceYm?: string,
  split?: CcCuotaSplit,
  printedPrincipal: number | null = null
): number {
  const nowYm = referenceYm ?? currentCalendarYm();
  const progress = installmentProgressPayments(payList);
  const totalPaid = payList.reduce((sum, p) => {
    if (p.cuota_current == null || p.cuota_current <= 0) return sum;
    const stmtYm = paymentBillingMonth(p);
    if (!stmtYm) return sum;
    if (ymCompare(stmtYm, nowYm) <= 0) return sum + p.amount;
    return sum;
  }, 0);
  if (payList.some((p) => unindexedPaymentCompletesContract(p, payList, pr.cuotas_totales, nowYm))) return pr.cuotas_totales;
  if (cuotasPayPrincipal(totalPaid, pr, printedPrincipal)) return pr.cuotas_totales;

  let paid = 0;
  for (const p of progress) {
    const stmtYm = paymentBillingMonth(p);
    if (!stmtYm) continue;
    if (ymCompare(stmtYm, nowYm) <= 0) {
      paid = Math.max(paid, p.cuota_current!);
    }
  }

  const cuotaAmounts = cuotaAmountsForPurchase(pr, payList, split);
  for (const p of payList) {
    if (p.cuota_current != null && p.cuota_current > 0) continue;
    // cuota 00/N preamble: cuota_current null but cuota_total known → informational only, not paid
    if (p.cuota_current == null && (p.cuota_total ?? 0) > 0) continue;
    const stmtYm = paymentBillingMonth(p);
    if (!stmtYm || ymCompare(stmtYm, nowYm) > 0) continue;
    if (p.amount <= 0) continue;
    for (let i = 0; i < cuotaAmounts.length; i++) {
      if (sameCoin(cuotaAmounts[i]!, p.amount, pr.currency)) {
        paid = Math.max(paid, i + 1);
        break;
      }
    }
  }

  return Math.min(pr.cuotas_totales, paid);
}

/**
 * Plan slots already billed on statements (for RESTAN / saldo).
 * Tracks indexed cuotas paid only — «00/N» resumen rows are informational and do not consume a slot.
 */
export function planInstallmentsConsumed(
  pr: PurchaseRow,
  payList: PaymentRow[],
  referenceYm?: string,
  split?: CcCuotaSplit,
  printedPrincipal: number | null = null
): number {
  return ledgerInstallmentsPaid(pr, payList, referenceYm, split, printedPrincipal);
}

/**
 * Per-cuota amounts: indexed PDF payment rows when present, else the plan's total split by the
 * issuer's rule (`split`, `CcIssuerDef.cuota_split`; floor when the account is not known).
 */
export function cuotaAmountsForPurchase(pr: PurchaseRow, payList: PaymentRow[], split?: CcCuotaSplit): number[] {
  const n = pr.cuotas_totales;
  const amounts = splitPrincipalIntoCuotaAmounts(pr.total_amount, n, currencyMinorDigits(pr.currency), split);
  for (const p of installmentProgressPayments(payList)) {
    const k = p.cuota_current!;
    if (k >= 1 && k <= n) amounts[k - 1] = p.amount;
  }
  return amounts;
}

/** The principal the plan's statements print (`ccInstallmentPrintedPrincipalByPlan`); null when none does or they disagree. */
function printedPrincipalOfPlan(accountId: number, planId: number): number | null {
  return ccInstallmentPrintedPrincipalByPlan(accountId).principal.get(planId) ?? null;
}

type PurchaseInstallmentSchedule = {
  purchase: PurchaseRow;
  firstDueYm: string;
  cuotaAmounts: number[];
  /** Settled cuotas (PAGADAS). */
  installmentsPaid: number;
  /** Billed slots on plan incl. resumen (next index = this value). */
  planSlotsConsumed: number;
};

/** The billing months with a statement of `currency` on file. */
function statementMonthsOnFile(accountId: number, currency: string): ReadonlySet<string> {
  const memo = historyTierMemo<string, ReadonlySet<string>>("cc_statement_months_on_file");
  const key = `${accountId}|${currency}`;
  let months = memo.get(key);
  if (!months) {
    const own = listCcStatementsForAccount(accountId).filter((st) => st.currency === currency && isStatementSourceKind(st.source_kind));
    months = new Set(own.flatMap((st) => st.billing_month ?? []));
    memo.set(key, months);
  }
  return months;
}

/**
 * `paid`, and the cuotas right after it that fell due in months whose statement is not on file while a later
 * statement of the plan's currency is: the bank billed them, on statements nobody has. The first month whose statement
 * is on file and does not print its cuota ends the count: nothing says the ones after it were billed. Without it a plan whose last cuotas were on missing statements stayed owed for good.
 */
function withCuotasOnMissingStatements(paid: number, pr: PurchaseRow, firstDueYm: string, accountId: number, referenceYm: string): number {
  const onFile = statementMonthsOnFile(accountId, pr.currency);
  let last = "";
  for (const month of onFile) if (month <= referenceYm && month > last) last = month;
  let billed = paid;
  while (billed < pr.cuotas_totales) {
    const due = installmentDueYm(firstDueYm, billed);
    if (due >= last || onFile.has(due)) break;
    billed += 1;
  }
  return billed;
}

function buildPurchaseInstallmentSchedule(
  pr: PurchaseRow,
  payList: PaymentRow[],
  referenceYm?: string,
  accountId?: number
): PurchaseInstallmentSchedule | null {
  const n = pr.cuotas_totales;
  if (n <= 0 || pr.total_amount <= 0) return null;
  const firstDueYm = purchaseFirstDueYm(pr, payList, accountId);
  const split = accountId != null ? ccCuotaSplitForAccount(accountId) : undefined;
  const printedPrincipal = accountId != null ? printedPrincipalOfPlan(accountId, pr.id) : null;
  const throughGaps = (paid: number) =>
    accountId != null ? withCuotasOnMissingStatements(paid, pr, firstDueYm, accountId, referenceYm ?? currentCalendarYm()) : paid;
  const installmentsPaid = throughGaps(ledgerInstallmentsPaid(pr, payList, referenceYm, split, printedPrincipal));
  const planSlotsConsumed = throughGaps(planInstallmentsConsumed(pr, payList, referenceYm, split, printedPrincipal));
  return {
    purchase: pr,
    firstDueYm,
    cuotaAmounts: cuotaAmountsForPurchase(pr, payList, split),
    installmentsPaid,
    planSlotsConsumed,
  };
}

function installmentDueYm(firstDueYm: string, installmentIndex: number): string {
  return addCalendarMonths(firstDueYm, installmentIndex);
}

function purchaseExistsThroughMonthEnd(pr: PurchaseRow, ym: string): boolean {
  return String(pr.purchase_date).trim() <= ccLedgerMonthEndIso(ym);
}

/** Cuota amount due in calendar month `ym` (plan schedule; unpaid only for current/future totals). */
function scheduledCuotaDueInMonth(
  sched: PurchaseInstallmentSchedule,
  ym: string,
  opts?: { unpaidOnly?: boolean }
): number {
  if (!purchaseExistsThroughMonthEnd(sched.purchase, ym)) return 0;
  const start = opts?.unpaidOnly ? sched.planSlotsConsumed : 0;
  const due: number[] = [];
  for (let i = start; i < sched.cuotaAmounts.length; i++) {
    if (installmentDueYm(sched.firstDueYm, i) === ym) due.push(sched.cuotaAmounts[i]!);
  }
  return sumStoredIn(due, sched.purchase.currency);
}

/** Outstanding principal on the plan (unbilled / unpaid cuotas from next slot). */
function scheduledOutstandingPrincipal(sched: PurchaseInstallmentSchedule): number {
  return sumStoredIn(sched.cuotaAmounts.slice(sched.planSlotsConsumed), sched.purchase.currency);
}

/** End-of-month plan balance: cuotas with due month after `ym` (full plan for historial). */
function scheduledRemainingPrincipalAfterYm(sched: PurchaseInstallmentSchedule, ym: string): number {
  if (!purchaseExistsThroughMonthEnd(sched.purchase, ym)) return 0;
  return sumStoredIn(
    sched.cuotaAmounts.filter((_, i) => ymCompare(installmentDueYm(sched.firstDueYm, i), ym) > 0),
    sched.purchase.currency
  );
}

/** A sum over the card's schedules rounded to their (one) plan currency's coin; no schedule: as is. */
function roundPlanSum(total: number, schedules: ReadonlyMap<number, PurchaseInstallmentSchedule>): number {
  const first = schedules.values().next().value;
  return first ? roundToCurrency(total, first.purchase.currency) : total;
}

function buildSchedulesByPurchaseId(
  purchasesRaw: PurchaseRow[],
  paymentsByPurchase: Map<number, PaymentRow[]>,
  referenceYm?: string,
  accountId?: number
): Map<number, PurchaseInstallmentSchedule> {
  const out = new Map<number, PurchaseInstallmentSchedule>();
  for (const pr of purchasesRaw) {
    const sched = buildPurchaseInstallmentSchedule(
      pr,
      paymentsByPurchase.get(pr.id) ?? [],
      referenceYm,
      accountId
    );
    if (sched) out.set(pr.id, sched);
  }
  return out;
}

function collectScheduleTimelineBounds(
  purchasesRaw: PurchaseRow[],
  schedules: Map<number, PurchaseInstallmentSchedule>
): { minYm: string; maxYm: string } | null {
  const nowYm = currentCalendarYm();
  let minYm: string | null = null;
  let maxYm: string | null = nowYm;
  for (const pr of purchasesRaw) {
    const pm = parseYearMonth(pr.purchase_date.slice(0, 7));
    if (pm) minYm = minYm == null || ymCompare(pm, minYm) < 0 ? pm : minYm;
    const sched = schedules.get(pr.id);
    if (!sched) continue;
    const lastDue = installmentDueYm(sched.firstDueYm, sched.cuotaAmounts.length - 1);
    if (maxYm == null || ymCompare(lastDue, maxYm) > 0) maxYm = lastDue;
  }
  if (minYm == null || maxYm == null) return null;
  if (ymCompare(nowYm, maxYm) > 0) maxYm = nowYm;
  if (ymCompare(minYm, maxYm) > 0) return null;
  return { minYm, maxYm };
}

/** Plan cuotas due each month (all indices — for month-end saldo / historial). */
function scheduledPaymentsPlanDueByMonth(
  purchasesRaw: PurchaseRow[],
  paymentsByPurchase: Map<number, PaymentRow[]>,
  accountId?: number
): Map<string, number> {
  const schedules = buildSchedulesByPurchaseId(purchasesRaw, paymentsByPurchase, undefined, accountId);
  const bounds = collectScheduleTimelineBounds(purchasesRaw, schedules);
  const out = new Map<string, number>();
  if (!bounds) return out;
  for (const ym of expandYearMonthsInclusive(bounds.minYm, bounds.maxYm)) {
    let total = 0;
    for (const sched of schedules.values()) {
      total += scheduledCuotaDueInMonth(sched, ym);
    }
    total = roundPlanSum(total, schedules);
    if (total > 0) out.set(ym, total);
  }
  return out;
}

function purchaseLabel(pr: PurchaseRow): string {
  return (pr.description_merged ?? pr.merchant ?? "Compra").trim() || "Compra";
}

/** Per-purchase cuota lines due each calendar month (plan schedule; matches `scheduledPaymentsPlanDueByMonth` totals). */
export function scheduledPaymentsPlanBreakdownByMonth(
  purchasesRaw: PurchaseRow[],
  paymentsByPurchase: Map<number, PaymentRow[]>,
  accountId?: number
): Map<string, CcInstallmentMonthBreakdown[]> {
  const schedules = buildSchedulesByPurchaseId(purchasesRaw, paymentsByPurchase, undefined, accountId);
  const bounds = collectScheduleTimelineBounds(purchasesRaw, schedules);
  const out = new Map<string, CcInstallmentMonthBreakdown[]>();
  if (!bounds) return out;

  for (const ym of expandYearMonthsInclusive(bounds.minYm, bounds.maxYm)) {
    const entries: CcInstallmentMonthBreakdown[] = [];
    for (const sched of schedules.values()) {
      if (!purchaseExistsThroughMonthEnd(sched.purchase, ym)) continue;
      for (let i = 0; i < sched.cuotaAmounts.length; i++) {
        if (installmentDueYm(sched.firstDueYm, i) !== ym) continue;
        const amount_clp = sched.cuotaAmounts[i]!;
        if (amount_clp <= 0) continue;
        entries.push({
          purchase_id: sched.purchase.canonical_row_id,
          label: purchaseLabel(sched.purchase),
          installment_index: i,
          installment_count: sched.purchase.cuotas_totales,
          amount: amount_clp,
        });
      }
    }
    if (entries.length > 0) out.set(ym, entries);
  }
  return out;
}

/** End-of-month plan saldo: Σ cuotas with due month after `ym` (matches flujos historial / chart tail). */
function scheduledTotalRemainingByMonth(
  purchasesRaw: PurchaseRow[],
  paymentsByPurchase: Map<number, PaymentRow[]>,
  accountId?: number
): Map<string, number> {
  const schedules = buildSchedulesByPurchaseId(purchasesRaw, paymentsByPurchase, undefined, accountId);
  const bounds = collectScheduleTimelineBounds(purchasesRaw, schedules);
  const out = new Map<string, number>();
  if (!bounds) return out;
  for (const ym of expandYearMonthsInclusive(bounds.minYm, bounds.maxYm)) {
    let total = 0;
    for (const sched of schedules.values()) {
      total += scheduledRemainingPrincipalAfterYm(sched, ym);
    }
    out.set(ym, roundPlanSum(total, schedules));
  }
  return out;
}

/**
 * Fail fast when multiple statement plans share the same logical fingerprint. A plan not from a
 * statement (`source = 'manual'`) is its own purchase: two identical purchases converted to cuotas
 * are two plans with one fingerprint.
 */
export function assertNoDuplicateInstallmentPurchaseFingerprints(
  accountId: number,
  purchases: readonly Pick<
    PurchaseRow,
    | "id"
    | "canonical_row_id"
    | "purchase_date"
    | "total_amount"
    | "currency"
    | "cuotas_totales"
    | "merchant"
    | "twin_index"
    | "source"
  >[]
): void {
  const byKey = new Map<string, { ids: number[]; canonical_row_ids: string[] }>();
  for (const pr of purchases) {
    if (pr.source === "manual") continue;
    const key = installmentPurchaseLedgerDedupeKey(pr);
    const entry = byKey.get(key) ?? { ids: [], canonical_row_ids: [] };
    entry.ids.push(pr.id);
    entry.canonical_row_ids.push(pr.canonical_row_id);
    byKey.set(key, entry);
  }
  for (const [fingerprint, entry] of byKey) {
    if (entry.ids.length <= 1) continue;
    const sortedIds = [...entry.ids].sort((a, b) => a - b);
    throw new Error(
      `duplicate installment purchase fingerprint for account ${accountId}: fingerprint=${JSON.stringify(fingerprint)} purchase_ids=${sortedIds.join(",")} canonical_row_ids=${entry.canonical_row_ids.join(",")}`
    );
  }
}

/** Drop contract-summary purchases when a non-summary row exists for the same fingerprint. */
export function filterInstallmentContractSummaryPurchases(purchases: PurchaseRow[]): PurchaseRow[] {
  const detailKeys = new Set<string>();
  for (const pr of purchases) {
    if (!isInstallmentContractSummaryMerchant(pr.merchant)) {
      detailKeys.add(installmentPurchaseLedgerDedupeKey(pr));
    }
  }
  return purchases.filter((pr) => {
    if (!isInstallmentContractSummaryMerchant(pr.merchant)) return true;
    return !detailKeys.has(installmentPurchaseLedgerDedupeKey(pr));
  });
}

/** Schedule load: contract-summary filter only (no fingerprint dedupe). */
export function filterLedgerPurchasesForSchedule(purchases: PurchaseRow[]): PurchaseRow[] {
  return filterInstallmentContractSummaryPurchases(purchases);
}

/**
 * One stream's plan ledger (docs/history/card-statement-streams-plan.md §C): the card's plans in `currency`
 * (a plan's currency is its statement's) and their stored cuotas. Every schedule figure is built per
 * stream, natively; a frame figure converts every other stream into the frame (`planStreamFrame.ts`).
 */
function loadLedgerPurchasesAndPayments(accountId: number, currency: string): {
  purchasesRaw: PurchaseRow[];
  paymentsByPurchase: Map<number, PaymentRow[]>;
  cancelledPurchaseIds: Set<number>;
  /** Plans the bank paid off at once (`cc_plan_prepayments`): no cuota left to bill, still bought. */
  prepaidPurchaseIds: Set<number>;
  /** `purchasesRaw` minus nota-cancelled and prepaid plans — the only set schedule math may see. */
  schedulePurchases: PurchaseRow[];
} {
  const purchasesDb = ledgerPlans(accountId).filter((p) => p.currency === currency);

  assertNoDuplicateInstallmentPurchaseFingerprints(accountId, purchasesDb);
  const purchasesRaw = filterLedgerPurchasesForSchedule(purchasesDb);

  const streamPlanIds = new Set(purchasesDb.map((p) => p.id));
  const allPayments = ledgerPlanCuotas(accountId).filter((c) => streamPlanIds.has(c.purchase_id));

  const paymentsByPurchase = new Map<number, PaymentRow[]>();
  for (const row of allPayments) {
    // A «00/N» row is stored with no cuota number (the ledger merge); a 0 here would count as
    // cuota 1 billed.
    if (row.cuota_current === 0) {
      throw new Error(
        `cc_installment_payments ${row.id} (purchase ${row.purchase_id}) stores cuota 0: a 00/N row must carry no cuota number — re-run the card merge`
      );
    }
    const list = paymentsByPurchase.get(row.purchase_id) ?? [];
    list.push(row);
    paymentsByPurchase.set(row.purchase_id, list);
  }

  // A refunded (nota-cancelled) plan has no future cuotas: it must not contribute to any
  // schedule aggregate (plan due months, remainders, live cupo). The June-2026 statement's
  // printed «cupo utilizado en cuotas» matches the plan outstanding only with these excluded.
  const cancelledPurchaseIds = loadCancelledInstallmentPurchaseIds(
    accountId,
    currency,
    purchasesRaw,
    paymentsByPurchase
  );
  // A prepaid plan has no cuota left either (`ccPlanPrepaymentsRead.ts`); unlike a cancelled one its
  // purchase stays a purchase, so it is not in `cancelledPurchaseIds` (the gastos readers).
  const prepaidPurchaseIds = prepaidPlanIds(accountId);
  const schedulePurchases =
    cancelledPurchaseIds.size === 0 && prepaidPurchaseIds.size === 0
      ? purchasesRaw
      : purchasesRaw.filter((p) => !cancelledPurchaseIds.has(p.id) && !prepaidPurchaseIds.has(p.id));
  return { purchasesRaw, paymentsByPurchase, cancelledPurchaseIds, prepaidPurchaseIds, schedulePurchases };
}

/**
 * One stream's schedule purchases as daily plan-debt events, in `currency` (a plan is a contract in
 * its statement's currency): +the contract value on the purchase date — its principal for a
 * plan the statements print with interest, whose interest then bills cuota by cuota at each
 * statement close (`ccInstallmentInterestBillingEvents`), as the bank counts it.
 */
export function listSchedulePurchaseEvents(accountId: number, currency: string): { iso: string; amount: number }[] {
  const { schedulePurchases } = loadLedgerPurchasesAndPayments(accountId, currency);
  const interest = new Map(ccInstallmentInterestForAccount(accountId).map((p) => [p.purchase_id, p] as const));
  const scheduled = schedulePurchases.filter(
    (p) =>
      /^\d{4}-\d{2}-\d{2}$/.test(String(p.purchase_date ?? "")) &&
      Number.isFinite(p.total_amount) &&
      p.total_amount > 0
  );
  const events: { iso: string; amount: number }[] = scheduled.map((p) => ({
    iso: String(p.purchase_date),
    amount: interest.get(p.id)?.principal ?? p.total_amount,
  }));
  const scheduledIds = new Set(scheduled.map((p) => p.id));
  if ([...interest.keys()].some((id) => scheduledIds.has(id))) {
    events.push(...ccInstallmentInterestBillingEvents(accountId, currency, scheduledIds));
  }
  return events;
}

/**
 * Plan cuota breakdown keyed by calendar due month (YYYY-MM), every stream's plans: each entry in its
 * plan's currency (the expense lines build each cuota in its plan's money).
 */
export function installmentPlanBreakdownByMonth(accountId: number): Map<string, CcInstallmentMonthBreakdown[]> {
  const out = new Map<string, CcInstallmentMonthBreakdown[]>();
  for (const currency of cardPlanCurrencies(accountId)) {
    const { schedulePurchases, paymentsByPurchase } = loadLedgerPurchasesAndPayments(accountId, currency);
    for (const [month, entries] of scheduledPaymentsPlanBreakdownByMonth(schedulePurchases, paymentsByPurchase, accountId)) {
      out.set(month, [...(out.get(month) ?? []), ...entries]);
    }
  }
  return out;
}

function purchaseDateIso(iso: string): string {
  return String(iso ?? "").trim().slice(0, 10);
}

type NotaCreditRow = {
  amountAbs: number;
  occurredIso: string;
  /** Statement month (YYYY-MM) the nota posted on — banks backdate `occurredIso`, never this. */
  statementYm: string | null;
};

type CancellablePurchase = Pick<PurchaseRow, "id" | "purchase_date" | "total_amount"> & {
  /** Statement month (YYYY-MM) of the plan's first billed row (cuota 00/1). */
  firstBilledYm?: string | null;
};

/**
 * A full-principal NOTA DE CREDITO annuls the plan when either:
 * - its transaction date is strictly after the purchase date (plain refund), or
 * - it posts on a statement strictly after the plan's first-billed statement (refund
 *   backdated to the purchase date — e.g. Santander dates the credit at the original
 *   transaction; the posting statement is the evidence a bank cannot backdate).
 * A same-date nota on the plan's own first statement never matches: that shape is an
 * instant reversal of a same-day non-installment twin, which this matcher cannot see
 * (the gastos-line pairing annuls the twin instead).
 */
export function cancelledInstallmentPurchaseIdsByNotaCredit(opts: {
  purchases: readonly CancellablePurchase[];
  notaCredits: readonly NotaCreditRow[];
  /** The plans' and credits' currency (the card's plan currency). */
  currency: string;
}): Set<number> {
  // Below the plan tolerance of 10.000 pesos (`pesoScaledCardThreshold`: 10,00 of a dollar or a euro) a nota
  // is a gastos adjustment, never a plan's annulment.
  const minCredit = pesoScaledCardThreshold(NOTA_DE_CREDITO_MATCH_MIN_CLP, opts.currency);
  const cancelled = new Set<number>();
  const usedCreditIdx = new Set<number>();
  const purchases = [...opts.purchases]
    .filter((p) => p.total_amount > 0)
    .sort((a, b) => purchaseDateIso(a.purchase_date).localeCompare(purchaseDateIso(b.purchase_date)));
  const credits = [...opts.notaCredits]
    .filter((c) => c.amountAbs >= minCredit)
    .sort((a, b) => a.occurredIso.localeCompare(b.occurredIso));

  for (const purchase of purchases) {
    const pDate = purchaseDateIso(purchase.purchase_date);
    const firstBilledYm = purchase.firstBilledYm ?? null;
    for (let i = 0; i < credits.length; i++) {
      if (usedCreditIdx.has(i)) continue;
      const c = credits[i]!;
      if (c.amountAbs !== purchase.total_amount) continue;

      const byTransactionDate =
        c.occurredIso > pDate &&
        calendarMonthsAfterPurchase(pDate, c.occurredIso) <=
          NOTA_DE_CREDITO_MAX_CALENDAR_MONTHS_AFTER_PURCHASE;
      const byLaterStatement =
        c.statementYm != null &&
        firstBilledYm != null &&
        c.statementYm > firstBilledYm &&
        calendarMonthsAfterPurchase(pDate, `${c.statementYm}-01`) <=
          NOTA_DE_CREDITO_MAX_CALENDAR_MONTHS_AFTER_PURCHASE;
      if (!byTransactionDate && !byLaterStatement) continue;

      cancelled.add(purchase.id);
      usedCreditIdx.add(i);
      break;
    }
  }
  return cancelled;
}

/**
 * Ledger-backed cancelled purchases (NOTA DE CREDITO match with month window). Asked once per
 * expense line, and read from card tables only, so kept in the history tier (`cacheRegistry.ts`).
 */
export function cancelledInstallmentPurchaseIdsForAccount(accountId: number): Set<number> {
  const memo = historyTierMemo<number, Set<number>>("cancelled_installment_purchase_ids");
  let ids = memo.get(accountId);
  if (!ids) {
    // Every stream's (a nota cancels a plan of its own currency).
    ids = new Set<number>();
    for (const currency of cardPlanCurrencies(accountId)) {
      for (const id of loadLedgerPurchasesAndPayments(accountId, currency).cancelledPurchaseIds) ids.add(id);
    }
    memo.set(accountId, ids);
  }
  return new Set(ids);
}

/** Statement month (YYYY-MM) of the plan's earliest billed row (cuota 00 preamble counts). */
function purchaseFirstBilledYm(payList: readonly PaymentRow[]): string | null {
  let minYm: string | null = null;
  for (const p of payList) {
    const ym = paymentBillingMonth(p);
    if (ym && (minYm == null || ymCompare(ym, minYm) < 0)) minYm = ym;
  }
  return minYm;
}

function loadCancelledInstallmentPurchaseIds(
  accountId: number,
  /** The plans' stream: a nota cancels a plan in its own currency. */
  frame: string,
  purchasesRaw: readonly Pick<PurchaseRow, "id" | "purchase_date" | "total_amount">[],
  paymentsByPurchase: ReadonlyMap<number, PaymentRow[]>
): Set<number> {
  // No plan, nothing to cancel (and no frame to read: the ledger is read for any account).
  if (purchasesRaw.length === 0) return new Set();
  const notaRows = oneShotCreditLines(accountId, frame);
  const notaCredits: NotaCreditRow[] = [];
  for (const row of notaRows) {
    if (!isNotaDeCreditoMerchant(row.merchant)) continue;
    const occurredIso = normalizeTransactionDateIso(row.occurred);
    if (!occurredIso || !/^\d{4}-\d{2}-\d{2}$/.test(occurredIso)) continue;
    notaCredits.push({
      amountAbs: Math.abs(row.amount),
      occurredIso,
      statementYm: statementPeriodMonthFromParsedRow({
        period_to: row.stmt_period_to,
        statement_date: row.stmt_statement_date,
      }),
    });
  }
  return cancelledInstallmentPurchaseIdsByNotaCredit({
    purchases: purchasesRaw.map((p) => ({
      ...p,
      firstBilledYm: purchaseFirstBilledYm(paymentsByPurchase.get(p.id) ?? []),
    })),
    notaCredits,
    currency: frame,
  });
}

/** One stream's plan cuotas billed in each facturación month, in `currency`. */
export function creditCardInstallmentPaymentsByBillingMonth(accountId: number, currency: string): Map<string, number> {
  if (planCount(accountId) === 0) return new Map();
  const { schedulePurchases, paymentsByPurchase } = loadLedgerPurchasesAndPayments(accountId, currency);
  return knownMonths(accountId, scheduledPaymentsPlanDueByMonth(schedulePurchases, paymentsByPurchase, accountId));
}

/**
 * Month-end remaining installment principal by calendar month (YYYY-MM).
 * Same series as historial de cuotas and valorización (scheduled plan saldo).
 */
export function installmentRemainingByCalendarMonth(accountId: number, currency: string): Map<string, number> {
  if (planCount(accountId) === 0) return new Map();
  const { schedulePurchases, paymentsByPurchase } = loadLedgerPurchasesAndPayments(accountId, currency);
  return knownMonths(accountId, scheduledTotalRemainingByMonth(schedulePurchases, paymentsByPurchase, accountId));
}

/** A plan's months without those a card that may have been replaced does not know (`cards/cardReplacements.ts`). */
function knownMonths(accountId: number, byMonth: Map<string, number>): Map<string, number> {
  return new Map([...byMonth].filter(([month]) => cardPlansKnownIn(accountId, month)));
}

/**
 * The principal no close has billed yet after facturación `billingMonth`, over every plan bought
 * through `purchasedThroughIso` — the bank's «saldo capital cuotas» frame. Unlike
 * {@link installmentRemainingByCalendarMonth} there is no calendar month-end cut: a plan bought
 * in the open cycle bills after the last close whatever calendar month it was bought in.
 *
 * A plan with a cuota left to bill contributes its principal less the cuotas already billed (a
 * cuota is billed when its billing month is `billingMonth` or earlier; it counts at its printed
 * amount, or the issuer's split while unprinted). The principal is what its statements print on
 * every cuota line (`ccInstallmentPrintedPrincipalByPlan`), else its total. Summing the unbilled
 * cuotas instead was a few pesos off the bank in two ways: Santander bills each cuota rounded
 * half up and the split rounded down (+53 on a Santander card, 2026-11-12), and BCI stores «Total a pagar» =
 * N × cuota above its principal (+7 on the BCI card, 2026-11-12). An interest plan's billed cuotas carry their share
 * of the interest (`ccInstallmentInterestBillingEvents`'s split), which is not principal, so
 * those shares are added back. `cuotas` counts the unbilled cuotas. A null `billingMonth` (no
 * facturación closed yet) leaves every cuota unbilled.
 */
export function installmentRemainderAfterFacturacion(
  accountId: number,
  billingMonth: string | null,
  purchasedThroughIso: string,
  /** The stream: the remainder of the plans in this currency, in it. */
  currency: string
): { amount: number; cuotas: number } {
  if (planCount(accountId) === 0) return { amount: 0, cuotas: 0 };
  return installmentRemainderReader(accountId, purchasedThroughIso, currency)(billingMonth);
}

/**
 * {@link installmentRemainderAfterFacturacion} split by the facturación that bills it: after
 * `billingMonth`, one entry per later billing month with an unbilled cuota, in month order, each
 * the principal that month's close retires — the remainder after the previous month less the
 * remainder after it, the same rule read twice, so the entries add up to the remainder after
 * `billingMonth` exactly (the last month leaves 0).
 */
export function installmentRemainderByFacturacion(
  accountId: number,
  billingMonth: string | null,
  purchasedThroughIso: string,
  /** The stream: the plans in this currency, in it. */
  currency: string
): { billing_month: string; amount: number }[] {
  if (planCount(accountId) === 0) return [];
  const read = installmentRemainderReader(accountId, purchasedThroughIso, currency);
  const months = read.unbilledMonths(billingMonth);
  const out: { billing_month: string; amount: number }[] = [];
  let before = read(billingMonth).amount;
  for (const month of months) {
    const after = read(month).amount;
    out.push({ billing_month: month, amount: roundToCurrency(before - after, currency) });
    before = after;
  }
  if (before !== 0) {
    throw new Error(`Account ${accountId}: ${before} of installment principal left after its last billing month`);
  }
  return out;
}

type InstallmentRemainderReader = ((billingMonth: string | null) => { amount: number; cuotas: number }) & {
  /** The billing months after `billingMonth` that bill a cuota, ascending. */
  unbilledMonths: (billingMonth: string | null) => string[];
};

function installmentRemainderReader(accountId: number, purchasedThroughIso: string, currency: string): InstallmentRemainderReader {
  const { schedulePurchases, paymentsByPurchase } = loadLedgerPurchasesAndPayments(accountId, currency);
  const schedules = [...buildSchedulesByPurchaseId(schedulePurchases, paymentsByPurchase, undefined, accountId).values()].filter(
    (sched) => String(sched.purchase.purchase_date).trim() <= purchasedThroughIso
  );
  const printed = ccInstallmentPrintedPrincipalByPlan(accountId);
  const interestByPlan = new Map(ccInstallmentInterestForAccount(accountId).map((p) => [p.purchase_id, p]));
  const coin = 10 ** currencyMinorDigits(currency);
  const read = (billingMonth: string | null): { amount: number; cuotas: number } => {
    let amount = 0;
    let cuotas = 0;
    for (const sched of schedules) {
      const pr = sched.purchase;
      let billed = 0;
      let billedInterest = 0;
      let unbilled = 0;
      const n = sched.cuotaAmounts.length;
      const interestMinor = Math.round((interestByPlan.get(pr.id)?.interest ?? 0) * coin);
      for (let i = 0; i < n; i++) {
        if (billingMonth && ymCompare(installmentDueYm(sched.firstDueYm, i), billingMonth) <= 0) {
          billed += sched.cuotaAmounts[i]!;
          billedInterest += (Math.round((interestMinor * (i + 1)) / n) - Math.round((interestMinor * i) / n)) / coin;
        } else {
          unbilled += 1;
        }
      }
      if (unbilled === 0) continue;
      if (printed.conflicting.has(pr.id)) {
        throw new Error(`installment plan ${pr.id}: its cuota lines print different principals`);
      }
      const principal = printed.principal.get(pr.id) ?? pr.total_amount;
      const remainder = roundToCurrency(principal - billed + billedInterest, currency);
      if (remainder <= 0) {
        throw new Error(
          `installment plan ${pr.id}: ${unbilled} cuota(s) left to bill but its billed cuotas (${billed}) ` +
            `cover its principal ${principal}`
        );
      }
      amount += remainder;
      cuotas += unbilled;
    }
    return { amount: roundToCurrency(amount, currency), cuotas };
  };
  const unbilledMonths = (billingMonth: string | null): string[] => {
    const months = new Set<string>();
    for (const sched of schedules) {
      for (let i = 0; i < sched.cuotaAmounts.length; i++) {
        const due = installmentDueYm(sched.firstDueYm, i);
        if (!billingMonth || ymCompare(due, billingMonth) > 0) months.add(due);
      }
    }
    return [...months].sort(ymCompare);
  };
  return Object.assign(read, { unbilledMonths });
}

/** One stream's live outstanding installment principal (cupo utilizado en cuotas), in `currency`; null when it is not known. */
export function liveCreditCardOutstanding(accountId: number, currency: string): number | null {
  if (openReplacement(accountId) != null) return null;
  if (planCount(accountId) === 0) return null;
  const { schedulePurchases, paymentsByPurchase } = loadLedgerPurchasesAndPayments(accountId, currency);
  const nowYm = currentCalendarYm();
  const schedules = buildSchedulesByPurchaseId(schedulePurchases, paymentsByPurchase, nowYm, accountId);
  let total = 0;
  for (const sched of schedules.values()) {
    total += scheduledOutstandingPrincipal(sched);
  }
  return roundPlanSum(total, schedules);
}

/** One stream's facturado from its ledger purchases billing on `billingMonth` (one cuota per purchase), in `currency`. */
export function ledgerFacturadoForBillingMonth(
  accountId: number,
  billingMonth: string,
  currency: string
): number {
  if (planCount(accountId) === 0) return 0;
  const { purchasesRaw, paymentsByPurchase } = loadLedgerPurchasesAndPayments(accountId, currency);
  const schedules = buildSchedulesByPurchaseId(
    purchasesRaw,
    paymentsByPurchase,
    billingMonth,
    accountId
  );
  const statements = listCcStatementsForAccount(accountId);
  const next: number[] = [];
  for (const pr of purchasesRaw) {
    if (billingMonthForLedgerPurchase(accountId, pr, statements) !== billingMonth) continue;
    const sched = schedules.get(pr.id);
    if (!sched) continue;
    const idx = sched.planSlotsConsumed;
    if (idx >= sched.cuotaAmounts.length) continue;
    next.push(sched.cuotaAmounts[idx]!);
  }
  return sumStoredIn(next, currency);
}

/**
 * Explanatory copy for the ledger meta is an i18n key (resolved client-side via t() —
 * master.json `account.creditCard.payByRule.ledger`): cuotas por facturación semantics —
 * each row is one facturación (cierre ~20) with its pagar-hasta (~10 next month); PDFs pin
 * amounts/progress/pay-by; open/projected months follow the plan; rows roll off past pay-by.
 *
 * Saldo-line semantics (formerly a payload prose field nothing rendered): deuda tras pago =
 * Σ plan cuotas of later facturaciones (suffix sum; last row 0); historial month-end saldo =
 * Σ cuotas whose facturación is after that month.
 */
const PAY_BY_RULE_I18N_KEY = "account.creditCard.payByRule.ledger";

function installmentHistoryMonthsFromLedgerData(
  purchasesRaw: PurchaseRow[],
  paymentsByPurchase: Map<number, PaymentRow[]>,
  accountId: number
): {
  month: string;
  remaining_balance: number;
  installment_payments: number;
  ledger_remaining_installments: number;
}[] {
  const schedules = buildSchedulesByPurchaseId(purchasesRaw, paymentsByPurchase, undefined, accountId);
  const payByMonth = scheduledPaymentsPlanDueByMonth(purchasesRaw, paymentsByPurchase, accountId);
  const remainingByMonth = scheduledTotalRemainingByMonth(purchasesRaw, paymentsByPurchase, accountId);
  const bounds = collectScheduleTimelineBounds(purchasesRaw, schedules);
  if (!bounds) return [];

  return expandYearMonthsInclusive(bounds.minYm, bounds.maxYm).filter((ym) => cardPlansKnownIn(accountId, ym)).map((ym) => {
    const remaining = remainingByMonth.get(ym) ?? 0;
    return {
      month: ym,
      remaining_balance: remaining,
      installment_payments: payByMonth.get(ym) ?? 0,
      ledger_remaining_installments: remaining,
    };
  });
}

export type CcInstallmentsDbPayload = {
  account_id: number;
  meta: {
    installment_purchase_count: number;
    installment_payment_count: number;
    /** master.json key resolved client-side — never prose (bilingual UI). */
    pay_by_rule_i18n_key: string;
  };
  purchases: CcInstallmentPurchaseComputed[];
  active_purchases_max_installments: number;
  purchases_completed: CcInstallmentPurchaseComputed[];
  hidden_cancelled_purchases: CcInstallmentPurchaseComputed[];
  months: CcInstallmentCalendarMonthRow[];
  installment_history_months: {
    month: string;
    remaining_balance: number;
    installment_payments: number;
    ledger_remaining_installments: number;
  }[];
  totals: {
    /** Null while the card's debt is not known (`cards/cardReplacements.ts`). */
    total_remaining_principal: number | null;
    next_calendar_month_total: number | null;
    next_calendar_month: string | null;
  };
};

/**
 * One stream's plan schedule as the card payload reads it, every figure in the stream's `currency`
 * (docs/history/card-statement-streams-plan.md §C: a plan is a contract in its statement's currency).
 */
export type CcInstallmentStreamSchedule = {
  currency: string;
  purchase_count: number;
  payment_count: number;
  /** «Compras activas» of the stream, in their order, before the money bars (`withActivePurchaseBars`). */
  active: CcInstallmentPurchaseComputed[];
  purchases_completed: CcInstallmentPurchaseComputed[];
  hidden_cancelled_purchases: CcInstallmentPurchaseComputed[];
  /**
   * «Cuotas por facturación» over the stream's whole schedule (none rolled off): each month's cuotas
   * and `debt_after` in the stream's currency, with the day its cuotas were actually paid
   * (`retired_on`, the cuota retirement against the stream's own payments; null: the pay-by).
   */
  months: (CcInstallmentCalendarMonthRow & { retired_on: string | null })[];
  installment_history_months: CcInstallmentsDbPayload["installment_history_months"];
  total_remaining_principal: number | null;
};

/**
 * The card's plan payload in its billing frame (`cardBillingCurrency`): the frame stream's schedule
 * as it is, and every other stream's plans converted into the frame (`planStreamAmountInFrame`: a
 * facturación's cuotas and the debt after it at the stored mid on that facturación's pay-by − 1 —
 * a closed month's own, an open or projected month's latest stored mid, today's —; the remaining
 * principal at the current month's). Each purchase row keeps its own plan's money (the served shape
 * gains its currency in docs/history/card-statement-streams-plan.md S3a). The per-stream schedules are
 * {@link ccInstallmentStreamSchedules}.
 */
export function ccInstallmentsDbApiPayload(accountId: number): CcInstallmentsDbPayload {
  return ccInstallmentsDbApiPayloadWithStreams(accountId).payload;
}

/**
 * {@link ccInstallmentsDbApiPayload} with the per-stream schedules it was built from
 * ({@link ccInstallmentStreamSchedules}: each stream natively, the frame stream's being what the
 * billing views read as `ledgerMonths`, `planScheduleMonthsFromHistory`).
 */
export function ccInstallmentsDbApiPayloadWithStreams(accountId: number): {
  payload: CcInstallmentsDbPayload;
  streams: Map<string, CcInstallmentStreamSchedule>;
} {
  const frame = cardBillingCurrency(accountId);
  const streams = ccInstallmentStreamSchedules(accountId);
  const own = streams.get(frame) ?? streamInstallmentSchedule(accountId, frame);
  const others = [...streams.values()].filter((s) => s.currency !== frame);
  const todayYmd = chileCalendarTodayYmd();
  const toFrame = (st: CcInstallmentStreamSchedule, amount: number, month: string, what: string): number =>
    planStreamAmountInFrame(accountId, st.currency, amount, month, `Account ${accountId} ${what} (${st.currency.toUpperCase()} cuota plans)`, frame);
  // Today's figures of another stream (its remaining principal, its plans' money bars) are read in the
  // facturación today falls in, whose pay-by is ahead: the latest stored mid, today's.
  const currentFacturacion = billingMonthContainingPurchase(accountId, todayYmd);

  // Months: the frame stream's figures plus every other stream's in the frame. A month's cuotas of
  // another stream are converted once and its plans' cuotas apportioned to that figure, so the
  // breakdown adds up to the month's total exactly (as the frame stream's does).
  const monthRows = new Map<string, CcInstallmentStreamSchedule["months"][number]>();
  for (const m of own.months) monthRows.set(m.month, { ...m, breakdown: [...m.breakdown] });
  // A stream's month with cuotas and no breakdown (none listed) leaves the merged month unchecked.
  const hasBreakdown = (m: { total: number; breakdown: readonly unknown[] }) => m.total === 0 || m.breakdown.length > 0;
  const mergedMonths = new Map<string, boolean>(own.months.map((m) => [m.month, hasBreakdown(m)]));
  // Months another stream contributes to (the frame stream's alone are checked by its own builder).
  const merged = new Set<string>();
  const retiredByStream: Map<string, string | null>[] = [new Map(own.months.map((m) => [m.month, m.total > 0 ? m.retired_on : "-"]))];
  for (const st of others) {
    const retired = new Map<string, string | null>();
    for (const m of st.months) {
      retired.set(m.month, m.total > 0 ? m.retired_on : "-");
      const what = `Account ${accountId} cuotas of ${m.month} (${st.currency.toUpperCase()} cuota plans)`;
      const converted = planStreamPartsInFrame(accountId, st.currency, m.total, m.breakdown.map((b) => b.amount), m.month, what, frame);
      const breakdown = m.breakdown.map((b, i) => ({ ...b, amount: converted.parts[i]! }));
      const row = monthRows.get(m.month);
      if (row) {
        row.total = roundToCurrency(row.total + converted.total, frame);
        row.breakdown.push(...breakdown);
      } else {
        monthRows.set(m.month, { ...m, total: converted.total, breakdown, debt_after: 0 });
      }
      mergedMonths.set(m.month, (mergedMonths.get(m.month) ?? true) && hasBreakdown(m));
      merged.add(m.month);
    }
    retiredByStream.push(retired);
  }
  // Every stream's breakdown adds up to its total, so the merged month's does too: a difference throws.
  for (const month of merged) {
    const row = monthRows.get(month)!;
    if (!mergedMonths.get(month) || row.breakdown.length === 0) continue;
    const breakdownSum = roundToCurrency(row.breakdown.reduce((s, b) => s + b.amount, 0), frame);
    if (breakdownSum !== row.total) {
      throw new Error(`installment month breakdown mismatch for account ${accountId} month ${month} (every stream in the frame): breakdown=${breakdownSum} total=${row.total}`);
    }
  }
  const allMonths = [...monthRows.values()].sort((a, b) => ymCompare(a.month, b.month));
  // Debt left after each facturación, in the frame: the suffix sum of the frame totals.
  let acc = 0;
  for (let i = allMonths.length - 1; i >= 0; i--) {
    allMonths[i]!.debt_after = acc;
    acc = roundToCurrency(acc + allMonths[i]!.total, frame);
  }
  // A month's cuotas are paid once every stream's are (the day the last stream's were), else on its pay-by.
  const retiredOn = (month: string): string | null => {
    let latest: string | null = null;
    for (const byMonth of retiredByStream) {
      if (!byMonth.has(month)) continue;
      const d = byMonth.get(month)!;
      if (d === "-") continue;
      if (d == null) return null;
      if (latest == null || d > latest) latest = d;
    }
    return latest;
  };
  const months: CcInstallmentCalendarMonthRow[] = allMonths
    .filter((row) => (retiredOn(row.month) ?? row.pay_by_date) >= todayYmd)
    .map(({ retired_on: _r, ...row }) => row);

  // History: per month, the frame stream's plus every other stream's in the frame. A history month is a
  // facturación month (`installmentHistoryMonthsFromLedgerData`: the cuotas that facturación's close
  // bills and the remainder after it, the schedule's billing months), so another stream's figures
  // convert at that facturación's statement frame, as its `months` row does.
  const history = new Map<string, CcInstallmentsDbPayload["installment_history_months"][number]>(
    own.installment_history_months.map((h) => [h.month, { ...h }])
  );
  for (const st of others) {
    for (const h of st.installment_history_months) {
      const remaining = toFrame(st, h.remaining_balance, h.month, `cuota debt after ${h.month}`);
      const payments = toFrame(st, h.installment_payments, h.month, `cuotas of ${h.month}`);
      const row = history.get(h.month) ?? { month: h.month, remaining_balance: 0, installment_payments: 0, ledger_remaining_installments: 0 };
      row.remaining_balance = roundToCurrency(row.remaining_balance + remaining, frame);
      row.ledger_remaining_installments = row.remaining_balance;
      row.installment_payments = roundToCurrency(row.installment_payments + payments, frame);
      history.set(h.month, row);
    }
  }
  const installment_history_months = [...history.values()].sort((a, b) => ymCompare(a.month, b.month));

  // The money bars compare plans in one money: each plan's total in the frame (another stream's at the
  // current facturación's rate); each row keeps its own plan's money.
  const frameTotalOf = new Map<number, number>();
  for (const st of others) {
    for (const p of st.active) {
      const total = p.cuota_progress?.total;
      if (total == null || p.purchase_db_id == null) continue;
      frameTotalOf.set(p.purchase_db_id, toFrame(st, total, currentFacturacion, `total of plan ${p.purchase_db_id}`));
    }
  }
  const activeBars = withActivePurchaseBars(
    sortActivePurchases([...own.active, ...others.flatMap((st) => st.active)]),
    frameTotalOf.size === 0 ? undefined : (p) => (p.purchase_db_id != null ? frameTotalOf.get(p.purchase_db_id) : undefined) ?? p.cuota_progress!.total
  );
  let total_remaining_principal = own.total_remaining_principal;
  for (const st of others) {
    if (total_remaining_principal == null || st.total_remaining_principal == null) continue;
    total_remaining_principal = roundToCurrency(
      total_remaining_principal + toFrame(st, st.total_remaining_principal, currentFacturacion, "remaining principal"),
      frame
    );
  }

  // Próximo pago = the next upcoming cuota payment, by its PAY month (when the money leaves): `months`
  // rows roll off once their pay-by passes, so the first with a positive total is the next payment.
  let next_calendar_month: string | null = null;
  let next_calendar_month_total: number | null = null;
  const nextPaymentMonth = months.find((m) => m.total > 0);
  if (nextPaymentMonth) {
    next_calendar_month = nextPaymentMonth.pay_by_date.slice(0, 7);
    next_calendar_month_total = nextPaymentMonth.total;
  }
  const all = [own, ...others];
  const payload: CcInstallmentsDbPayload = {
    account_id: accountId,
    meta: {
      installment_purchase_count: all.reduce((n, st) => n + st.purchase_count, 0),
      installment_payment_count: all.reduce((n, st) => n + st.payment_count, 0),
      pay_by_rule_i18n_key: PAY_BY_RULE_I18N_KEY,
    },
    purchases: activeBars.purchases,
    active_purchases_max_installments: activeBars.max_installments,
    purchases_completed: others.length === 0 ? own.purchases_completed : all.flatMap((st) => st.purchases_completed).sort(completedOrder),
    hidden_cancelled_purchases: all.flatMap((st) => st.hidden_cancelled_purchases),
    months,
    installment_history_months,
    totals: {
      total_remaining_principal,
      next_calendar_month_total,
      next_calendar_month,
    },
  };
  return { payload, streams };
}

/**
 * «Cuotas por facturación» per stream, each natively in its currency (docs/history/card-statement-streams-plan.md
 * §B, the payload's `by_currency`): the frame stream first, then every other stream with cuotas ahead,
 * each stream's months rolled off by its own rule (a month's cuotas paid, else its pay-by passed), as
 * the frame-summed `months` are. A card whose plans are all in its frame has one stream, `months`
 * itself; empty with no cuotas ahead.
 */
export function installmentMonthsByCurrency(
  accountId: number,
  frameMonths: readonly CcInstallmentCalendarMonthRow[]
): { currency: string; months: CcInstallmentCalendarMonthRow[] }[] {
  const frame = cardBillingCurrency(accountId);
  if (cardNonFramePlanCurrencies(accountId).length === 0) {
    return frameMonths.length > 0 ? [{ currency: frame, months: [...frameMonths] }] : [];
  }
  const todayYmd = chileCalendarTodayYmd();
  const out: { currency: string; months: CcInstallmentCalendarMonthRow[] }[] = [];
  for (const st of ccInstallmentStreamSchedules(accountId).values()) {
    const months = st.months
      .filter((m) => ((m.total > 0 ? m.retired_on : null) ?? m.pay_by_date) >= todayYmd)
      .map(({ retired_on: _r, ...m }) => m);
    if (months.length > 0) out.push({ currency: st.currency, months });
  }
  return out;
}

/** «Compras completadas» order: the latest purchase month first, then by label. */
function completedOrder(a: CcInstallmentPurchaseComputed, b: CcInstallmentPurchaseComputed): number {
  const cmp = ymCompare(b.purchase_month ?? "1970-01", a.purchase_month ?? "1970-01");
  if (cmp !== 0) return cmp;
  return a.label.localeCompare(b.label);
}

/** Each stream's plan schedule (`cardPlanCurrencies`, the frame first), natively in its currency. */
export function ccInstallmentStreamSchedules(accountId: number): Map<string, CcInstallmentStreamSchedule> {
  return new Map(cardPlanCurrencies(accountId).map((currency) => [currency, streamInstallmentSchedule(accountId, currency)] as const));
}

/**
 * One stream's facturación months as the billing views read them (`CcInstallmentMonthRow`, the
 * cuotas each close bills, over the whole history), in `currency`: what the facturaciones' and the
 * detalle's cuota a pagar read (`ledgerMonths`). The one source: the stream schedule's history
 * months ({@link planScheduleMonthsFromHistory} over `installment_history_months`, which the
 * billing-detail bundle reads from the schedule it already built); empty without plans.
 */
export function planScheduleMonthsForStream(accountId: number, currency: string): CcInstallmentMonthRow[] {
  if (planCount(accountId) === 0) return [];
  const { schedulePurchases, paymentsByPurchase } = loadLedgerPurchasesAndPayments(accountId, currency);
  return planScheduleMonthsFromHistory(installmentHistoryMonthsFromLedgerData(schedulePurchases, paymentsByPurchase, accountId));
}

/** A stream schedule's history months as `ledgerMonths` rows: each facturación's billed cuotas. */
export function planScheduleMonthsFromHistory(history: CcInstallmentsDbPayload["installment_history_months"]): CcInstallmentMonthRow[] {
  return history.map((h) => ({ month: h.month, total: h.installment_payments, breakdown: [] }));
}

function streamInstallmentSchedule(accountId: number, currency: string): CcInstallmentStreamSchedule {
  const { purchasesRaw, paymentsByPurchase, cancelledPurchaseIds: nota_cancelled_ids, prepaidPurchaseIds, schedulePurchases } =
    loadLedgerPurchasesAndPayments(accountId, currency);
  // Neither has a cuota left to show: «Compras activas» lists neither.
  const cancelledPurchaseIds = new Set([...nota_cancelled_ids, ...prepaidPurchaseIds]);
  let db_payment_count = 0;
  for (const pays of paymentsByPurchase.values()) db_payment_count += pays.length;
  const nowYm = currentCalendarYm();
  const schedules = buildSchedulesByPurchaseId(purchasesRaw, paymentsByPurchase, nowYm, accountId);

  const statements = listCcStatementsForAccount(accountId);
  const computed: CcInstallmentPurchaseComputed[] = [];
  const fromFeed = feedCreatedPlanIds();
  const progressPlans = new Map<number, Parameters<typeof cuotaProgressForPurchase>[0]>();
  for (const pr of purchasesRaw) {
    const payList = paymentsByPurchase.get(pr.id) ?? [];
    const principal = pr.total_amount;
    const sched = schedules.get(pr.id);
    const split = ccCuotaSplitForAccount(accountId);
    const printedPrincipal = printedPrincipalOfPlan(accountId, pr.id);
    const installments_paid =
      sched?.installmentsPaid ?? ledgerInstallmentsPaid(pr, payList, nowYm, split, printedPrincipal);
    const first_due_month = sched?.firstDueYm ?? purchaseFirstDueYm(pr, payList, accountId);
    const cuotaAmounts =
      sched?.cuotaAmounts ?? cuotaAmountsForPurchase(pr, payList, split);
    const planSlotsConsumed =
      sched?.planSlotsConsumed ?? planInstallmentsConsumed(pr, payList, nowYm, split, printedPrincipal);
    const nextIndex = planSlotsConsumed;
    const nextCuota =
      nextIndex < cuotaAmounts.length
        ? (cuotaAmounts[nextIndex] ?? cuotaAmounts[cuotaAmounts.length - 1] ?? 0)
        : cuotaAmounts.length > 0
          ? cuotaAmounts[cuotaAmounts.length - 1]!
          : 0;

    const remaining_principal = sched
      ? scheduledOutstandingPrincipal(sched)
      : Math.max(0, roundToCurrency(principal - installmentProgressPayments(payList).reduce((s, x) => s + x.amount, 0), pr.currency));

    const remaining_installments = Math.max(0, pr.cuotas_totales - installments_paid);

    const label = (pr.description_merged ?? pr.merchant ?? "Compra").trim() || "Compra";
    const payment_statements = indexedInstallmentPaymentStatements(payList);
    // Filled once the facturaciones' payment dates are known (below).
    if (sched) {
      progressPlans.set(pr.id, {
        installmentCount: pr.cuotas_totales,
        firstDueYm: first_due_month,
        cuotaAmounts,
        installmentsPaid: installments_paid,
        currency: pr.currency,
      });
    }
    const cuota_progress: CcCuotaProgress | null = null;

    let next_due_month: string | null = null;
    let next_installment_index: number | null = null;
    if (remaining_installments > 0 && nextIndex < pr.cuotas_totales) {
      next_installment_index = nextIndex;
      next_due_month = installmentDueYm(first_due_month, nextIndex);
    }

    let last_paid_month: string | null = null;
    if (installments_paid > 0) {
      last_paid_month = installmentDueYm(first_due_month, installments_paid - 1);
    } else if (planSlotsConsumed > 0 && nextIndex > 0) {
      last_paid_month = installmentDueYm(first_due_month, nextIndex - 1);
    }

    const origin = dataOriginFromCcPurchaseSource(pr.source);
    computed.push({
      purchase_db_id: pr.id,
      purchase_id: pr.canonical_row_id,
      can_delete: origin === "manual" && !fromFeed.has(pr.id),
      origin,
      purchase_source: ccPurchaseSourceLegacyFromOrigin(origin),
      label,
      principal,
      installment_count: pr.cuotas_totales,
      installments_paid,
      cuota: nextCuota,
      first_due_month,
      purchase_month: parseYearMonth(pr.purchase_date.slice(0, 7)),
      purchase_date: pr.purchase_date,
      purchase_billing_month: billingMonthContainingPurchase(accountId, pr.purchase_date, statements),
      remaining_installments,
      remaining_principal,
      next_due_month,
      next_installment_index,
      last_paid_month,
      upcoming_cuota: nextCuota,
      payment_statements,
      cuota_progress,
    });
  }

  const payByMonth = scheduledPaymentsPlanDueByMonth(schedulePurchases, paymentsByPurchase, accountId);
  const breakdownByMonth = scheduledPaymentsPlanBreakdownByMonth(
    schedulePurchases,
    paymentsByPurchase,
    accountId
  );
  const todayYmd = chileCalendarTodayYmd();

  // Pay-by evidence per facturación month: every payment row on a statement carries the
  // statement's PAGAR HASTA. Open/projected months derive it from the month's best published
  // close by the issuer's rule (`derivedPayByIso`, the facturaciones table's convention).
  const payByEvidenceByMonth = new Map<string, string>();
  const payByRule = ccDerivedPayByRuleForAccount(accountId);
  const derivedPayByForMonth = (month: string): string => {
    const iso = derivedPayByIso(closeDateForBillingMonth(accountId, month).close_iso, payByRule);
    if (!iso) throw new Error(`Account ${accountId}: no derivable pay-by for ${month}`);
    return iso;
  };
  for (const pays of paymentsByPurchase.values()) {
    for (const p of pays) {
      const ym = paymentBillingMonth(p);
      const iso = normalizeTransactionDateIso(p.pay_by_date);
      if (!ym || !iso) continue;
      const cur = payByEvidenceByMonth.get(ym);
      if (cur == null || iso > cur) payByEvidenceByMonth.set(ym, iso);
    }
  }

  // Real payment dates per facturación: when CLP payment evidence covers a month's billed
  // cuotas, its row rolls off (and its final-cuota purchases complete) on the payment day
  // instead of the pay-by — same convention as the daily deuda-en-cuotas walk. Capacity
  // (CLP facturado) and close dates come from statement headers keyed by close date: the
  // billing-detail views are built ON TOP of this payload, so they cannot be read here.
  const closeIsoByMonth = new Map<string, string>();
  for (const pays of paymentsByPurchase.values()) {
    for (const p of pays) {
      const ym = paymentBillingMonth(p);
      const closeIso = normalizeTransactionDateIso(p.statement_date);
      if (!ym || !closeIso) continue;
      const cur = closeIsoByMonth.get(ym);
      if (cur == null || closeIso > cur) closeIsoByMonth.set(ym, closeIso);
    }
  }

  // Suffix sums over the full plan: debt left after each facturación's cuotas are paid.
  const allPlanMonths = [...payByMonth.keys()].sort(ymCompare);
  const planCurrency = currency;
  const debtAfterByMonth = new Map<string, number>();
  {
    let acc = 0;
    for (let i = allPlanMonths.length - 1; i >= 0; i--) {
      const m = allPlanMonths[i]!;
      debtAfterByMonth.set(m, acc);
      acc = roundToCurrency(acc + (payByMonth.get(m) ?? 0), planCurrency);
    }
  }

  const facturadoByClose = streamFacturadoByCloseIso(accountId, currency);
  const { retired_on_by_month } = computeCuotaRetirements(
    allPlanMonths.map((month) => {
      const closeIso = closeIsoByMonth.get(month) ?? null;
      return {
        month,
        cuota: payByMonth.get(month) ?? 0,
        pay_by_iso: payByEvidenceByMonth.get(month) ?? derivedPayByForMonth(month),
        close_iso: closeIso,
        facturado: closeIso != null ? (facturadoByClose.get(closeIso) ?? null) : null,
      };
    }),
    listStreamPaymentEventsForAccount(accountId, planCurrency),
    currencyMinorDigits(planCurrency)
  );

  const months: CcInstallmentStreamSchedule["months"] = allPlanMonths
    .filter((month) => cardPlansKnownIn(accountId, month))
    .map((month) => {
      // Listed in the «Compras activas» order, so the two tables read the plans the same way.
      const breakdown = sortCuotaLinesInActiveOrder(breakdownByMonth.get(month) ?? [], computed);
      const total_clp = payByMonth.get(month) ?? 0;
      const breakdownSum = roundToCurrency(breakdown.reduce((s, b) => s + b.amount, 0), planCurrency);
      if (breakdown.length > 0 && breakdownSum !== total_clp) {
        throw new Error(
          `installment month breakdown mismatch for account ${accountId} month ${month}: breakdown=${breakdownSum} total=${total_clp}`
        );
      }
      const pay_by_date = payByEvidenceByMonth.get(month) ?? derivedPayByForMonth(month);
      return {
        month,
        total: total_clp,
        breakdown,
        pay_by_date,
        debt_after: debtAfterByMonth.get(month) ?? 0,
        // A facturación row stays visible through the day its cuotas are actually paid (real
        // payment date when evidence exists, else its pay-by), then rolls off — the same clock
        // that flips its final-cuota purchases to completed (`ccInstallmentsDbApiPayload`).
        retired_on: retired_on_by_month.get(month) ?? null,
      };
    });

  // A billed cuota is paid on the day its facturación is: the real payment date when the evidence
  // has one, else its pay-by — the clock `installmentPurchaseShowsActive` reads.
  const facturacionPaid = (billingMonth: string, payByIso: string | null): boolean =>
    todayYmd >= (retired_on_by_month.get(billingMonth) ?? payByIso ?? payByEvidenceByMonth.get(billingMonth) ?? derivedPayByForMonth(billingMonth));
  for (const c of computed) {
    const plan = progressPlans.get(c.purchase_db_id ?? -1);
    if (!plan) continue;
    c.cuota_progress = cuotaProgressForPurchase(plan, paymentsByPurchase.get(c.purchase_db_id!) ?? [], facturacionPaid);
  }

  const installment_history_months = installmentHistoryMonthsFromLedgerData(
    schedulePurchases,
    paymentsByPurchase,
    accountId
  );

  let total_remaining_principal = 0;
  const purchaseIsActive = (c: CcInstallmentPurchaseComputed): boolean => {
    if (cancelledPurchaseIds.has(c.purchase_db_id ?? -1)) return false;
    const payList = paymentsByPurchase.get(c.purchase_db_id ?? -1) ?? [];
    const finalYm = finalInstallmentPaymentBillingMonth(payList);
    return installmentPurchaseShowsActive(
      {
        remaining_installments: c.remaining_installments,
        remaining_principal: c.remaining_principal,
        installments_paid: c.installments_paid,
        installment_count: c.installment_count,
      },
      payList,
      todayYmd,
      finalYm != null ? (retired_on_by_month.get(finalYm) ?? null) : null
    );
  };
  // «Compras activas» order is a display shape the server owns: fewest cuotas left first, ties
  // broken by the first-cuota month, not by name (`ccActivePurchaseOrder.ts`).
  const active = sortActivePurchases(computed.filter(purchaseIsActive));
  for (const c of active) total_remaining_principal += c.remaining_principal;
  total_remaining_principal = roundToCurrency(total_remaining_principal, planCurrency);

  const purchases_completed = computed
    .filter((c) => !cancelledPurchaseIds.has(c.purchase_db_id ?? -1) && !purchaseIsActive(c))
    .sort(completedOrder);
  const hidden_cancelled_purchases = computed.filter((c) => cancelledPurchaseIds.has(c.purchase_db_id ?? -1));

  return {
    currency,
    purchase_count: purchasesRaw.length,
    payment_count: db_payment_count,
    active,
    purchases_completed,
    hidden_cancelled_purchases,
    months,
    installment_history_months,
    total_remaining_principal: openReplacement(accountId) == null ? total_remaining_principal : null,
  };
}
