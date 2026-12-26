import {
  DEPTO_PAYMENT_SCENARIO_TERMS,
  type DeptoMortgageSheetRow,
  type DeptoPaymentScenarioCell,
  type DeptoPaymentScenarioRow,
  isDeptoMortgagePaymentCuota,
} from "./deptoDividendosLedger.js";
import { addCalendarMonths } from "nw-tracker-contracts";
import { currencySmallestCoin } from "./displayUnits.js";
import { monthlyRateOfAnnual } from "./loanRate.js";
import type { LoanTerms } from "./loanTerms.js";
import { mortgageCuotaCycleOf, mortgageCuotaDueOn, mortgageCuotaWindow } from "./mortgageCuotaDay.js";
import { loanToPaymentRate, roundToPaymentCoin } from "./deptoDividendosLedger.js";

function roundUf5(v: number): number {
  return Math.round(v * 1e5) / 1e5;
}

type LedgerPaymentRow = { cuota: string; occurred_on: string };

/** What a loan's schedule is laid out by: its cuota's day, and the day its first cuota was due when somebody stated it. */
export type ScheduleTerms = Pick<LoanTerms, "cuota_day" | "first_cuota_on">;

/**
 * Where a loan's schedule counts from: the ledger's first cuota and the month it is scheduled in. That is
 * the cuota the stated first day is of, by its whole window: a lender may state the first day or the last.
 * With none stated, the month that cuota was paid in. A ledger opened once the stated cuota could be paid
 * and whose first cuota was paid after its window does not have it: it was paid before, nobody stated the
 * number of the one the ledger has, and it counts from that one's own payment too. A ledger opened earlier
 * cannot have missed it, so a late payment is still of it. Null before any cuota, and while nobody stated
 * the cuota's day.
 */
function scheduleStart(ledger: readonly LedgerPaymentRow[], terms: ScheduleTerms): { month: string; cuota: number } | null {
  const [first] = ledger
    .flatMap((r) => {
      const cuota = numericCuota(r.cuota);
      return cuota == null ? [] : [{ cuota, paidOn: r.occurred_on }];
    })
    .sort((a, b) => a.cuota - b.cuota);
  if (terms.cuota_day == null || first == null) return null;
  const own = { month: first.paidOn.slice(0, 7), cuota: first.cuota };
  if (terms.first_cuota_on == null) return own;
  const statedMonth = mortgageCuotaCycleOf(terms.first_cuota_on, terms.cuota_day);
  const window = mortgageCuotaWindow(statedMonth, terms.cuota_day);
  const openedBefore = ledger.some((r) => r.occurred_on < window.start);
  return openedBefore || first.paidOn <= window.end ? { month: statedMonth, cuota: first.cuota } : own;
}

/** The month cuota `cuotaNum` is scheduled in, counting from the ledger's first numeric cuota; null for one before it. */
export function mortgageScheduleMonthForCuota(firstScheduleMonth: string, firstCuotaNum: number, cuotaNum: number): string | null {
  const offset = cuotaNum - firstCuotaNum;
  return offset < 0 ? null : addCalendarMonths(firstScheduleMonth, offset);
}

/** The month the ledger's last numeric cuota was scheduled in; null when it has none or its day is not stated. */
export function lastLedgerCuotaScheduleMonth(ledger: readonly LedgerPaymentRow[], terms: ScheduleTerms): string | null {
  const start = scheduleStart(ledger, terms);
  return start && mortgageScheduleMonthForCuota(start.month, start.cuota, Math.max(...ledger.map((r) => numericCuota(r.cuota) ?? 0)));
}

/** The cuota after the ledger's last one and the day it is due from, whatever today is; null before the first cuota. */
export function nextCuotaOfLedger(ledger: readonly LedgerPaymentRow[], terms: ScheduleTerms): { cuota: number; due_on: string } | null {
  const month = lastLedgerCuotaScheduleMonth(ledger, terms);
  if (month == null || terms.cuota_day == null) return null;
  const last = Math.max(...ledger.map((r) => numericCuota(r.cuota) ?? 0));
  return { cuota: last + 1, due_on: mortgageCuotaDueOn(addCalendarMonths(month, 1), terms.cuota_day) };
}

function numericCuota(cuota: string): number | null {
  const n = parseInt(String(cuota).trim(), 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function paymentNumber(cuota: string, monthsPaid: number): number {
  return numericCuota(cuota) ?? monthsPaid;
}

function insuranceUfFromRow(row: DeptoMortgageSheetRow): number {
  if (row.total_seguros_uf != null && Number.isFinite(row.total_seguros_uf)) {
    return row.total_seguros_uf;
  }
  return (row.incendio_uf ?? 0) + (row.desgravamen_uf ?? 0);
}

function balanceUfBeforePayment(row: DeptoMortgageSheetRow): number | null {
  const after = row.credito_restante_uf;
  if (after == null || !Number.isFinite(after)) return null;
  const amort = (row.amortizacion_uf ?? 0) + (row.amortizacion_ext_uf ?? 0);
  return roundUf5(after + amort);
}

function balanceUfForNextPayment(row: DeptoMortgageSheetRow): number | null {
  const after = row.credito_restante_uf;
  if (after == null || !Number.isFinite(after)) return null;
  return roundUf5(after);
}

/**
 * What the loan owes today: the balance after the ledger's last row, a prepayment or a cuota alike (the
 * loader puts same-day rows in the order they were paid). Null when that row states none.
 */
export function ledgerBalanceOwed(ledger: readonly DeptoMortgageSheetRow[]): number | null {
  return ledger.at(-1)?.credito_restante_uf ?? null;
}

/** Whether a balance is none: the loan currency's smallest coin or less is the rounding of the last payment's parts. */
export function isPaidOffBalance(balance: number, loanCurrency: string): boolean {
  return balance <= currencySmallestCoin(loanCurrency);
}

/** Whether the ledger's last row left nothing owed. */
export function isLoanPaidOff(ledger: readonly DeptoMortgageSheetRow[]): boolean {
  const last = ledger.at(-1);
  return last?.credito_restante_uf != null && isPaidOffBalance(last.credito_restante_uf, last.loan_currency);
}

/** The level payment, interest included, that pays `balance` off in `cuotas` cuotas. */
export function annuityPayment(balance: number, monthlyRate: number, cuotas: number): number {
  return monthlyRate === 0 ? balance / cuotas : (balance * monthlyRate) / (1 - (1 + monthlyRate) ** -cuotas);
}

/**
 * How many cuotas the minimum of cuota `cuota` is spread over, itself included: the term less its number, plus the
 * loan's own `extraCuotas` (`loan.minimum_extra_cuotas`). With 1 the last one is the term's; with more, whoever pays
 * only the minimum still owes when the term ends, and goes on that many cuotas less one.
 */
export function minimumCuotasLeft(termCuotas: number, cuota: number, extraCuotas: number): number {
  return termCuotas - cuota + extraCuotas;
}

/** The minimum of a cuota: the annuity over {@link minimumCuotasLeft} at the yearly rate's month (`loanRate.ts`), plus insurance (loan currency). */
export function computeMortgageScenarioPaymentUf(
  balanceUfBefore: number,
  plazoMesesTotal: number,
  paymentNum: number,
  insuranceUf: number,
  annualRate: number,
  extraCuotas: number
): number | null {
  if (!Number.isFinite(balanceUfBefore) || balanceUfBefore <= 0) return null;
  const left = minimumCuotasLeft(plazoMesesTotal, paymentNum, extraCuotas);
  return left <= 0 ? null : roundUf5(annuityPayment(balanceUfBefore, monthlyRateOfAnnual(annualRate), left) + insuranceUf);
}

function scheduledPayment(
  paymentUf: number | null,
  scheduleYmd: string,
  currencies: { loan_currency: string; payment_currency: string }
): Pick<DeptoPaymentScenarioCell, "payment_uf" | "payment_clp"> {
  const ufClpDay = loanToPaymentRate(currencies.loan_currency, currencies.payment_currency, scheduleYmd);
  const paymentClp =
    paymentUf != null && ufClpDay != null && Number.isFinite(ufClpDay)
      ? roundToPaymentCoin(paymentUf * ufClpDay, currencies.payment_currency)
      : null;
  return { payment_uf: paymentUf, payment_clp: paymentClp };
}

/** What the scenario rows of a loan are computed by. */
type ScenarioLoan = { annualRate: number | null; termCuotas: number | null; extraCuotas: number | null };

function scenarioCell(
  plazo: number | null,
  sheetRow: DeptoMortgageSheetRow,
  monthsPaid: number,
  scheduleYmd: string,
  opts: { isNext: boolean } & ScenarioLoan
): Pick<DeptoPaymentScenarioCell, "payment_uf" | "payment_clp"> {
  const paymentNum = paymentNumber(sheetRow.cuota, monthsPaid);
  let paymentUf: number | null = null;
  if (plazo != null && opts.annualRate != null && opts.extraCuotas != null) {
    const bal = opts.isNext ? balanceUfForNextPayment(sheetRow) : balanceUfBeforePayment(sheetRow);
    if (bal != null) {
      paymentUf = computeMortgageScenarioPaymentUf(bal, plazo, paymentNum, insuranceUfFromRow(sheetRow), opts.annualRate, opts.extraCuotas);
    }
  }
  return scheduledPayment(paymentUf, scheduleYmd, sheetRow);
}

/**
 * The bank's posted cuota máxima (sheet `max_uf`), not an amortization scenario. The projected
 * next row carries the last paid cuota's máxima, assumed to hold until the end of the loan.
 */
function maxScenarioCell(sheetRow: DeptoMortgageSheetRow, scheduleYmd: string): DeptoPaymentScenarioCell {
  return { term: "max", ...scheduledPayment(sheetRow.max_uf, scheduleYmd, sheetRow) };
}

function buildScenarioRow(
  scheduleYmd: string,
  cuotaLabel: string,
  sheetRow: DeptoMortgageSheetRow,
  monthsPaid: number,
  opts: { isNext: boolean } & ScenarioLoan
): DeptoPaymentScenarioRow {
  const scenarios: DeptoPaymentScenarioCell[] = [];
  for (const term of DEPTO_PAYMENT_SCENARIO_TERMS) {
    const plazo = term * 12;
    if (opts.termCuotas != null && plazo >= opts.termCuotas) continue;
    // A shorter term the loan is already past is no choice any more.
    const past = plazo < paymentNumber(sheetRow.cuota, monthsPaid);
    scenarios.push({ term, ...scenarioCell(past ? null : plazo, sheetRow, monthsPaid, scheduleYmd, opts) });
  }
  scenarios.push(maxScenarioCell(sheetRow, scheduleYmd));
  const minCell = scenarioCell(opts.termCuotas, sheetRow, monthsPaid, scheduleYmd, opts);
  return {
    occurred_on: scheduleYmd,
    cuota: cuotaLabel,
    loan_currency: sheetRow.loan_currency,
    payment_currency: sheetRow.payment_currency,
    min_payment_uf: minCell.payment_uf,
    min_payment_clp: minCell.payment_clp,
    scenarios,
    ...(opts.isNext ? { is_next_payment: true } : {}),
  };
}

type ScenarioTerms = Pick<LoanTerms, "payment_type" | "cuota_day" | "first_cuota_on" | "annual_rate" | "term_cuotas" | "minimum_extra_cuotas">;

/** The lender's quote of one cuota: its minimum and maximum payment in UF (`mortgage_lender_quotes`). */
export type MortgageCuotaQuote = { cuota: number; min_uf: number; max_uf: number };

/**
 * Reference payment scenarios of a loan with a variable payment, on its schedule (its own cuota day
 * each month). None for a fixed payment (`nextAgreedCuota`), nor while nobody stated the type or the day.
 * The minimum is the annuity over the loan's own term at its own rate (`terms`); without either, or the
 * extra cuotas, it is null, and without the rate or the extra cuotas so are the term columns. Those use the same formula; `max` is the bank's posted cuota máxima (sheet `max_uf`).
 * CLP = UF × uf_daily on schedule date.
 * Appends a projected next-payment row at the end (shown first in the UI), on the schedule day of
 * the cuota after the ledger's last one: computed on what is owed today ({@link ledgerBalanceOwed}),
 * with the last cuota's insurance and máxima. When the lender has
 * quoted that cuota (`quote`, its number the next row's), the row's minimum and maximum are the
 * quote's and it carries `quoted`; the term columns stay projections. A loan paid off has no next row.
 */
export function buildDeptoPaymentScenarioRows(
  ledger: readonly DeptoMortgageSheetRow[],
  terms: ScenarioTerms,
  quote: MortgageCuotaQuote | null = null
): DeptoPaymentScenarioRow[] {
  const cuotaDay = terms.cuota_day;
  if (terms.payment_type !== "variable" || cuotaDay == null) return [];
  const loan: ScenarioLoan = { annualRate: terms.annual_rate, termCuotas: terms.term_cuotas, extraCuotas: terms.minimum_extra_cuotas };
  const start = scheduleStart(ledger, terms);
  if (!start) return [];

  const paymentRows = [...ledger]
    .filter((r) => isDeptoMortgagePaymentCuota(r.cuota))
    .sort((a, b) => {
      const c = a.occurred_on.localeCompare(b.occurred_on);
      return c !== 0 ? c : a.cuota.localeCompare(b.cuota);
    });

  const numericRows = paymentRows.filter((r) => numericCuota(r.cuota) != null);

  const historical: DeptoPaymentScenarioRow[] = [];
  let monthsPaid = 0;
  for (const sheetRow of numericRows) {
    const cuotaNum = numericCuota(sheetRow.cuota)!;
    const month = mortgageScheduleMonthForCuota(start.month, start.cuota, cuotaNum);
    if (!month) continue;
    monthsPaid += 1;
    historical.push(buildScenarioRow(mortgageCuotaDueOn(month, cuotaDay), sheetRow.cuota, sheetRow, monthsPaid, { isNext: false, ...loan }));
  }

  if (isLoanPaidOff(ledger)) return historical;
  const lastPaid = numericRows[numericRows.length - 1]!;
  const lastCuotaNum = numericCuota(lastPaid.cuota)!;
  const nextCuotaNum = lastCuotaNum + 1;
  // The next cuota keeps its own schedule day until it is logged, whatever today is (as «Upcoming»).
  const nextMonth = mortgageScheduleMonthForCuota(start.month, start.cuota, nextCuotaNum);
  if (!nextMonth) return [];
  const nextScheduleYmd = mortgageCuotaDueOn(nextMonth, cuotaDay);
  const nextRow = buildScenarioRow(
    nextScheduleYmd,
    String(nextCuotaNum),
    { ...lastPaid, cuota: String(nextCuotaNum), credito_restante_uf: ledgerBalanceOwed(ledger) },
    monthsPaid + 1,
    { isNext: true, ...loan }
  );
  if (quote != null && quote.cuota === nextCuotaNum) {
    const min = scheduledPayment(quote.min_uf, nextScheduleYmd, lastPaid);
    const max = { term: "max" as const, ...scheduledPayment(quote.max_uf, nextScheduleYmd, lastPaid) };
    return [
      ...historical,
      {
        ...nextRow,
        min_payment_uf: min.payment_uf,
        min_payment_clp: min.payment_clp,
        scenarios: nextRow.scenarios.map((c) => (c.term === "max" ? max : c)),
        quoted: true,
      },
    ];
  }

  return [...historical, nextRow];
}

/** The next cuota of a loan with a fixed payment. `outdated_by`: the day of the prepayment its payment was stated before, so the cuota is another one nobody stated yet. */
export type AgreedCuota = { cuota: number; due_on: string; payment_uf: number; payment_clp: number | null; loan_currency: string; outdated_by: string | null };

/**
 * The cuota after the ledger's last one of a loan with a fixed payment: the agreed payment, on its day.
 * Null while nobody stated its day or its payment, before its first cuota, and once nothing is owed or
 * the stated term is over.
 */
export function nextAgreedCuota(
  ledger: readonly DeptoMortgageSheetRow[],
  terms: Pick<LoanTerms, "payment_type" | "cuota_day" | "first_cuota_on" | "agreed_payment" | "agreed_payment_outdated_by" | "term_cuotas">
): AgreedCuota | null {
  if (terms.payment_type !== "fixed" || terms.cuota_day == null || terms.agreed_payment == null) return null;
  const next = nextCuotaOfLedger(ledger, terms);
  const last = ledger[ledger.length - 1];
  if (!next || !last || isLoanPaidOff(ledger)) return null;
  if (terms.term_cuotas != null && next.cuota > terms.term_cuotas) return null;
  return { ...next, ...scheduledPayment(terms.agreed_payment, next.due_on, last), payment_uf: terms.agreed_payment, loan_currency: last.loan_currency, outdated_by: terms.agreed_payment_outdated_by };
}
