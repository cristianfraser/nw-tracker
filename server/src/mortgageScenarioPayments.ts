import {
  DEPTO_PAYMENT_SCENARIO_TERMS,
  firstDeptoMortgagePaymentYmd,
  type DeptoMortgageSheetRow,
  type DeptoPaymentScenarioCell,
  type DeptoPaymentScenarioRow,
  isDeptoMortgagePaymentCuota,
} from "./deptoDividendosLedger.js";
import { addCalendarMonths } from "nw-tracker-contracts";
import type { LoanTerms } from "./loanTerms.js";
import { mortgageCuotaDueOn } from "./mortgageCuotaDay.js";
import { loanToPaymentRate, roundToPaymentCoin } from "./deptoDividendosLedger.js";

function roundUf5(v: number): number {
  return Math.round(v * 1e5) / 1e5;
}

/** Month (YYYY-MM) of the first mortgage payment: where the schedule counts from; null before any. */
function firstMortgageScheduleMonth(ledger: readonly { cuota: string; occurred_on: string }[]): string | null {
  return firstDeptoMortgagePaymentYmd(ledger)?.slice(0, 7) ?? null;
}

/** The month cuota `cuotaNum` is scheduled in, counting from the ledger's first numeric cuota; null for one before it. */
export function mortgageScheduleMonthForCuota(firstScheduleMonth: string, firstCuotaNum: number, cuotaNum: number): string | null {
  const offset = cuotaNum - firstCuotaNum;
  return offset < 0 ? null : addCalendarMonths(firstScheduleMonth, offset);
}

/** The month the ledger's last numeric cuota was scheduled in; null when it has none. */
export function lastLedgerCuotaScheduleMonth(ledger: readonly { cuota: string; occurred_on: string }[]): string | null {
  const first = firstMortgageScheduleMonth(ledger);
  const numeric = ledger.map((r) => numericCuota(r.cuota)).filter((n): n is number => n != null);
  if (first == null || numeric.length === 0) return null;
  return mortgageScheduleMonthForCuota(first, Math.min(...numeric), Math.max(...numeric));
}

/** The cuota after the ledger's last one and the day it is due from, whatever today is; null before the first cuota. */
export function nextCuotaOfLedger(ledger: readonly { cuota: string; occurred_on: string }[], cuotaDay: number): { cuota: number; due_on: string } | null {
  const month = lastLedgerCuotaScheduleMonth(ledger);
  if (month == null) return null;
  const last = Math.max(...ledger.map((r) => numericCuota(r.cuota) ?? 0));
  return { cuota: last + 1, due_on: mortgageCuotaDueOn(addCalendarMonths(month, 1), cuotaDay) };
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
 * French amortization P+I+seguros (UF) at the yearly rate ÷ 12 — matches Numbers `K36*r/(1-(1+r)^-n)+AY`,
 * over the term less the cuota's number plus the loan's own `extraCuotas` (`loan.minimum_extra_cuotas`).
 */
export function computeMortgageScenarioPaymentUf(
  balanceUfBefore: number,
  plazoMesesTotal: number,
  paymentNum: number,
  insuranceUf: number,
  annualRate: number,
  extraCuotas: number
): number | null {
  if (!Number.isFinite(balanceUfBefore) || balanceUfBefore <= 0) return null;
  if (plazoMesesTotal < paymentNum) return null;
  const remaining = plazoMesesTotal - paymentNum + extraCuotas;
  if (remaining <= 0) return null;
  const r = annualRate / 12;
  if (r === 0) return roundUf5(balanceUfBefore / remaining + insuranceUf);
  const denom = 1 - Math.pow(1 + r, -remaining);
  if (denom <= 1e-12) return null;
  return roundUf5((balanceUfBefore * r) / denom + insuranceUf);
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
  if (plazo != null && opts.annualRate != null && opts.extraCuotas != null && plazo >= paymentNum) {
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
    scenarios.push({ term, ...scenarioCell(plazo, sheetRow, monthsPaid, scheduleYmd, opts) });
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

type ScenarioTerms = Pick<LoanTerms, "payment_type" | "cuota_day" | "annual_rate" | "term_cuotas" | "minimum_extra_cuotas">;

/** The lender's quote of one cuota: its minimum and maximum payment in UF (`mortgage_lender_quotes`). */
export type MortgageCuotaQuote = { cuota: number; min_uf: number; max_uf: number };

/**
 * Reference payment scenarios of a loan with a variable payment, on its schedule (its own cuota day
 * each month). None for a fixed payment (`nextAgreedCuota`), nor while nobody stated the type or the day.
 * The minimum is the annuity over the loan's own term at its own rate (`terms`); without either, or the
 * extra cuotas, it is null, and without the rate or the extra cuotas so are the term columns. Those use the same formula; `max` is the bank's posted cuota máxima (sheet `max_uf`).
 * CLP = UF × uf_daily on schedule date.
 * Appends a projected next-payment row at the end (shown first in the UI), on the schedule day of
 * the cuota after the ledger's last one. When the lender has
 * quoted that cuota (`quote`, its number the next row's), the row's minimum and maximum are the
 * quote's and it carries `quoted`; the term columns stay projections.
 */
export function buildDeptoPaymentScenarioRows(
  ledger: readonly DeptoMortgageSheetRow[],
  terms: ScenarioTerms,
  quote: MortgageCuotaQuote | null = null
): DeptoPaymentScenarioRow[] {
  const cuotaDay = terms.cuota_day;
  if (terms.payment_type !== "variable" || cuotaDay == null) return [];
  const loan: ScenarioLoan = { annualRate: terms.annual_rate, termCuotas: terms.term_cuotas, extraCuotas: terms.minimum_extra_cuotas };
  const firstMonth = firstMortgageScheduleMonth(ledger);
  if (!firstMonth) return [];

  const paymentRows = [...ledger]
    .filter((r) => isDeptoMortgagePaymentCuota(r.cuota))
    .sort((a, b) => {
      const c = a.occurred_on.localeCompare(b.occurred_on);
      return c !== 0 ? c : a.cuota.localeCompare(b.cuota);
    });

  const numericRows = paymentRows.filter((r) => numericCuota(r.cuota) != null);
  if (numericRows.length === 0) return [];

  const firstCuotaNum = numericCuota(numericRows[0]!.cuota)!;

  const historical: DeptoPaymentScenarioRow[] = [];
  let monthsPaid = 0;
  for (const sheetRow of numericRows) {
    const cuotaNum = numericCuota(sheetRow.cuota)!;
    const month = mortgageScheduleMonthForCuota(firstMonth, firstCuotaNum, cuotaNum);
    if (!month) continue;
    monthsPaid += 1;
    historical.push(buildScenarioRow(mortgageCuotaDueOn(month, cuotaDay), sheetRow.cuota, sheetRow, monthsPaid, { isNext: false, ...loan }));
  }

  const lastPaid = numericRows[numericRows.length - 1]!;
  const lastCuotaNum = numericCuota(lastPaid.cuota)!;
  const nextCuotaNum = lastCuotaNum + 1;
  // The next cuota keeps its own schedule day until it is logged, whatever today is (as «Upcoming»).
  const nextMonth = mortgageScheduleMonthForCuota(firstMonth, firstCuotaNum, nextCuotaNum);
  if (!nextMonth) return [];
  const nextScheduleYmd = mortgageCuotaDueOn(nextMonth, cuotaDay);
  const nextRow = buildScenarioRow(
    nextScheduleYmd,
    String(nextCuotaNum),
    { ...lastPaid, cuota: String(nextCuotaNum) },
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

/** The next cuota of a loan with a fixed payment. */
export type AgreedCuota = { cuota: number; due_on: string; payment_uf: number; payment_clp: number | null; loan_currency: string };

/**
 * The cuota after the ledger's last one of a loan with a fixed payment: the agreed payment, on its day.
 * Null while nobody stated its day or its payment, before its first cuota, and once nothing is owed or
 * the stated term is over.
 */
export function nextAgreedCuota(
  ledger: readonly DeptoMortgageSheetRow[],
  terms: Pick<LoanTerms, "payment_type" | "cuota_day" | "agreed_payment" | "term_cuotas">
): AgreedCuota | null {
  if (terms.payment_type !== "fixed" || terms.cuota_day == null || terms.agreed_payment == null) return null;
  const next = nextCuotaOfLedger(ledger, terms.cuota_day);
  const last = ledger[ledger.length - 1];
  if (!next || !last || last.credito_restante_uf === 0) return null;
  if (terms.term_cuotas != null && next.cuota > terms.term_cuotas) return null;
  return { ...next, ...scheduledPayment(terms.agreed_payment, next.due_on, last), payment_uf: terms.agreed_payment, loan_currency: last.loan_currency };
}
