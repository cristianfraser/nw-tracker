import {
  DEPTO_PAYMENT_SCENARIO_TERMS,
  firstDeptoMortgagePaymentYmd,
  type DeptoMortgageSheetRow,
  type DeptoPaymentScenarioCell,
  type DeptoPaymentScenarioRow,
  isDeptoMortgagePaymentCuota,
} from "./deptoDividendosLedger.js";
import type { LoanTerms } from "./loanTerms.js";
import { loanToPaymentRate, roundToPaymentCoin } from "./deptoDividendosLedger.js";

/** Mortgage installments are scheduled on this day of each month (display + UF día lookup). */
export const MORTGAGE_PAYMENT_DAY_OF_MONTH = 11;

function roundUf5(v: number): number {
  return Math.round(v * 1e5) / 1e5;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function parseYmd(ymd: string): { y: number; m: number; d: number } | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd.trim());
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (!Number.isFinite(y) || mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  return { y, m: mo, d };
}

function addCalendarMonths(year: number, month: number, delta: number): { y: number; m: number } {
  const dt = new Date(Date.UTC(year, month - 1 + delta, 1));
  return { y: dt.getUTCFullYear(), m: dt.getUTCMonth() + 1 };
}

/** `YYYY-MM-11` for the calendar month of `ymd` (any day in that month). */
export function mortgageScheduleYmdInMonth(ymd: string): string | null {
  const p = parseYmd(ymd);
  if (!p) return null;
  return `${p.y}-${pad2(p.m)}-${pad2(MORTGAGE_PAYMENT_DAY_OF_MONTH)}`;
}

/** First schedule anchor: day 11 in the month of the first mortgage payment. */
export function firstMortgageScheduleYmd(ledger: readonly { cuota: string; occurred_on: string }[]): string | null {
  const first = firstDeptoMortgagePaymentYmd(ledger);
  if (!first) return null;
  return mortgageScheduleYmdInMonth(first);
}

/** Schedule date for numeric cuota `N` (day 11, counting from first numeric cuota). */
export function mortgageScheduleYmdForCuota(
  firstScheduleYmd: string,
  firstCuotaNum: number,
  cuotaNum: number
): string | null {
  const anchor = parseYmd(firstScheduleYmd);
  if (!anchor || !Number.isFinite(cuotaNum) || !Number.isFinite(firstCuotaNum)) return null;
  const offset = cuotaNum - firstCuotaNum;
  if (offset < 0) return null;
  const { y, m } = addCalendarMonths(anchor.y, anchor.m, offset);
  return `${y}-${pad2(m)}-${pad2(MORTGAGE_PAYMENT_DAY_OF_MONTH)}`;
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

/** French amortization P+I+seguros (UF) at the yearly rate ÷ 12 — matches Numbers `K36*r/(1-(1+r)^-n)+AY`. */
export function computeMortgageScenarioPaymentUf(
  balanceUfBefore: number,
  plazoMesesTotal: number,
  paymentNum: number,
  insuranceUf: number,
  annualRate: number
): number | null {
  if (!Number.isFinite(balanceUfBefore) || balanceUfBefore <= 0) return null;
  if (plazoMesesTotal < paymentNum) return null;
  const remaining = plazoMesesTotal - paymentNum + 3;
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

function scenarioCell(
  plazo: number | null,
  sheetRow: DeptoMortgageSheetRow,
  monthsPaid: number,
  scheduleYmd: string,
  opts: { isNext: boolean; annualRate: number | null }
): Pick<DeptoPaymentScenarioCell, "payment_uf" | "payment_clp"> {
  const paymentNum = paymentNumber(sheetRow.cuota, monthsPaid);
  let paymentUf: number | null = null;
  if (plazo != null && opts.annualRate != null && plazo >= paymentNum) {
    const bal = opts.isNext ? balanceUfForNextPayment(sheetRow) : balanceUfBeforePayment(sheetRow);
    if (bal != null) {
      paymentUf = computeMortgageScenarioPaymentUf(bal, plazo, paymentNum, insuranceUfFromRow(sheetRow), opts.annualRate);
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
  opts: { isNext: boolean; annualRate: number | null; termCuotas: number | null }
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

/** The lender's quote of one cuota: its minimum and maximum payment in UF (`mortgage_lender_quotes`). */
export type MortgageCuotaQuote = { cuota: number; min_uf: number; max_uf: number };

/**
 * Reference payment scenarios on the mortgage schedule (day 11 each month).
 * The minimum is the annuity over the loan's own term at its own rate (`terms`); without either it is
 * null, and without the rate so are the term columns. Those use the same formula; `max` is the bank's posted cuota máxima (sheet `max_uf`).
 * CLP = UF × uf_daily on schedule date.
 * Appends a projected next-payment row at the end (shown first in the UI), on the schedule day of
 * the cuota after the ledger's last one. When the lender has
 * quoted that cuota (`quote`, its number the next row's), the row's minimum and maximum are the
 * quote's and it carries `quoted`; the term columns stay projections.
 */
export function buildDeptoPaymentScenarioRows(
  ledger: readonly DeptoMortgageSheetRow[],
  terms: Pick<LoanTerms, "annual_rate" | "term_cuotas">,
  quote: MortgageCuotaQuote | null = null
): DeptoPaymentScenarioRow[] {
  const loan = { annualRate: terms.annual_rate, termCuotas: terms.term_cuotas };
  const firstSchedule = firstMortgageScheduleYmd(ledger);
  if (!firstSchedule) return [];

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
    const scheduleYmd = mortgageScheduleYmdForCuota(firstSchedule, firstCuotaNum, cuotaNum);
    if (!scheduleYmd) continue;
    monthsPaid += 1;
    historical.push(buildScenarioRow(scheduleYmd, sheetRow.cuota, sheetRow, monthsPaid, { isNext: false, ...loan }));
  }

  const lastPaid = numericRows[numericRows.length - 1]!;
  const lastCuotaNum = numericCuota(lastPaid.cuota)!;
  const nextCuotaNum = lastCuotaNum + 1;
  // The next cuota keeps its own schedule day until it is logged, whatever today is (as «Upcoming»).
  const nextScheduleYmd = mortgageScheduleYmdForCuota(firstSchedule, firstCuotaNum, nextCuotaNum);
  if (!nextScheduleYmd) return [];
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
