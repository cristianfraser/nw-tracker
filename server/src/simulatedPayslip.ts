/**
 * The payslip a declared income regime (`income_regimes`, `incomeRegimes.ts`) is expected to print
 * for a month, from its contract values and the month's legal parameters. Pure: the caller hands in
 * the parameters row (`payroll_parameters`), the UF of the pay day and the pay day itself.
 *
 * The arithmetic is the one `payslipChecks.ts` (`buildClPayslipChecks`) holds real payslips to, so a
 * regime read off a real payslip simulates that payslip's checked figures:
 * - taxable pay = the base salary, the legal gratification (25 % of the base, capped at 4,75
 *   minimum wages a year; a year the minimum-wage table does not list yet reads its newest wage:
 *   `estimatedMonthlyGratificationClp`) and the taxable extra haberes;
 * - the capped base = min(taxable pay, round(pension cap UF × UF));
 * - AFP = round(base × the fund's worker rate / 100) (the mandatory 10 % plus the commission);
 * - health = the legal 7 % of the base, plus `health_additional` = max(0, the plan in pesos − 7 %)
 *   when an Isapre plan is declared;
 * - unemployment (indefinite contract only; a fixed-term worker pays none) =
 *   round(min(taxable pay, round(unemployment cap UF × UF)) × the worker rate / 100);
 * - income tax = round(iuscTax(iuscTaxableClp(…), UTM, year));
 * - then the regime's extra descuentos (an APV, a life insurance), and net = gross − deductions.
 *
 * Every deduction is classified as `payslipExpenseLines.ts` classifies a real payslip's: the AFP
 * line's mandatory 10 % and the unemployment insurance are payroll savings, its commission and the
 * spending kinds (`PAYSLIP_EXPENSE_CATEGORY_BY_KIND`) are expenses, an APV is a voluntary saving.
 * Labels are the Spanish document text `payslipLineKind` recognises (not UI copy).
 */
import { isHomeCurrency } from "nw-tracker-contracts/dto/apiConstants";
import { estimatedMonthlyGratificationClp, iuscTax } from "./legalParameters.js";
import type { RegimeSimulationErrorCode } from "nw-tracker-contracts/dto/incomeRegimes";
import type { PayrollParametersRow } from "./payrollParametersApply.js";
import {
  iuscTaxableClp,
  legalHealthClp,
  PAYSLIP_EXPENSE_CATEGORY_BY_KIND,
  PAYSLIP_SAVINGS_DESTINATION_BY_KIND,
  splitPensionLine,
  type ClPayslipLineKind,
  type PayslipLineKind,
} from "./payslipLineKinds.js";

/** One line of a simulated payslip, in pesos. */
export type SimulatedPayslipLine = {
  side: "haber" | "descuento";
  kind: PayslipLineKind;
  label: string;
  amount: number;
  /** A haber line: whether it is taxable pay (imponible). */
  taxable?: boolean;
};

/** The payslip a regime is expected to print for a month, in pesos (whole pesos per line). */
export type SimulatedPayslip = {
  period_month: string;
  /** The expected pay day (the regime's pay-day rule for the month). */
  pay_day: string;
  lines: SimulatedPayslipLine[];
  gross: number;
  deductions: number;
  /** gross − deductions. */
  net: number;
  /** The deductions that are spending (health, income tax, the AFP's commission, insurance): gastos once real. */
  expense_deductions: number;
  /**
   * The deductions into accounts only payroll funds (the mandatory pension, the unemployment
   * insurance): the projection's deposits, since no other event of the app will record them.
   */
  payroll_savings: number;
  /**
   * The deductions into voluntary accounts (an APV): projected income, never projected deposits
   * (the account's own deposit event records them once they land).
   */
  voluntary_savings: number;
};

/**
 * A regime this month's data cannot simulate: a currency the simulation does not read, no worker
 * rate for its AFP in the parameters month used, no parameters at all, no UF for the pay day. The
 * projection is an optional estimate: its readers report this per regime instead of failing the
 * page (`incomeProjection.ts`, `GET /api/income/regimes`). Anything else thrown is a bug.
 */
export class RegimeSimulationError extends Error {
  readonly code: RegimeSimulationErrorCode;
  constructor(code: RegimeSimulationErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "RegimeSimulationError";
    this.code = code;
  }
}

/** A regime's extra line: an allowance or bonus (haber) or a voluntary deduction (descuento). */
export type SimulatedRegimeLine = {
  side: "haber" | "descuento";
  kind: ClPayslipLineKind;
  /** A haber: whether it is taxable pay; null on a descuento. */
  taxable: boolean | null;
  label: string;
  amount: number;
  currency: string;
};

/** What the simulation reads of a regime. */
export type SimulatedRegime = {
  contract_type: "indefinite" | "fixed_term";
  base_salary: number;
  currency: string;
  gratification: "legal" | "none";
  pension_fund: string;
  health_plan_amount: number | null;
  health_plan_currency: string | null;
  lines: readonly SimulatedRegimeLine[];
};

export type SimulatePayslipInput = {
  regime: SimulatedRegime;
  periodMonth: string;
  payDay: string;
  params: PayrollParametersRow;
  /** Pesos per UF on the pay day. */
  ufClp: number;
};

/** The Isapre plan in pesos on the pay day: a plan in pesos as stated, a plan in UF at the day's UF. */
function healthPlanPesos(regime: SimulatedRegime, ufClp: number): number | null {
  if (regime.health_plan_amount == null || regime.health_plan_currency == null) return null;
  if (isHomeCurrency(regime.health_plan_currency)) return Math.round(regime.health_plan_amount);
  if (regime.health_plan_currency === "uf") return Math.round(regime.health_plan_amount * ufClp); // convention-ok: an Isapre plan is priced in UF by its contract
  throw new RegimeSimulationError("unsupported_currency", `simulated payslip: a health plan in ${regime.health_plan_currency} — only pesos or UF`);
}

export function simulatePayslip(input: SimulatePayslipInput): SimulatedPayslip {
  const { regime, periodMonth, payDay, params: m, ufClp } = input;
  if (!isHomeCurrency(regime.currency)) throw new RegimeSimulationError("unsupported_currency", `simulated payslip: a salary in ${regime.currency} — only pesos are simulated`);
  for (const l of regime.lines) {
    if (!isHomeCurrency(l.currency)) throw new RegimeSimulationError("unsupported_currency", `simulated payslip: the line «${l.label}» in ${l.currency} — only pesos are simulated`);
  }
  if (!(ufClp > 0)) throw new RegimeSimulationError("no_uf", `simulated payslip: no UF for ${payDay}`);
  const year = Number(periodMonth.slice(0, 4));

  const lines: SimulatedPayslipLine[] = [];
  const base = Math.round(regime.base_salary);
  lines.push({ side: "haber", kind: "base_salary", label: "Sueldo base", amount: base, taxable: true });
  if (regime.gratification === "legal") {
    lines.push({ side: "haber", kind: "gratification", label: "Gratificación legal", amount: estimatedMonthlyGratificationClp(base, year), taxable: true });
  }
  for (const l of regime.lines) {
    if (l.side !== "haber") continue;
    if (l.taxable == null) throw new Error(`simulated payslip: the haber «${l.label}» does not say whether it is taxable`);
    lines.push({ side: "haber", kind: l.kind, label: l.label, amount: Math.round(l.amount), taxable: l.taxable });
  }
  const taxablePay = lines.filter((l) => l.taxable).reduce((s, l) => s + l.amount, 0);
  const taxableBase = Math.min(taxablePay, Math.round(m.pension_cap_uf * ufClp));

  const rate = m.afp_worker_rates[regime.pension_fund];
  if (rate == null) throw new RegimeSimulationError("no_pension_rate", `simulated payslip: no ${regime.pension_fund} rate in the ${m.period_month} parameters`);
  const pension = Math.round((taxableBase * rate) / 100);
  const health = legalHealthClp(taxableBase);
  const plan = healthPlanPesos(regime, ufClp);
  const healthAdditional = plan == null ? 0 : Math.max(0, plan - health);
  const unemployment =
    regime.contract_type === "indefinite"
      ? Math.round((Math.min(taxablePay, Math.round(m.unemployment_cap_uf * ufClp)) * m.afc_worker_rate) / 100)
      : 0;
  const taxable = iuscTaxableClp({ taxablePay, pension, healthPaid: health + healthAdditional, unemployment, taxableBase });
  const incomeTax = Math.round(iuscTax(taxable, m.utm, year));

  lines.push({ side: "descuento", kind: "pension", label: "AFP", amount: pension });
  lines.push({ side: "descuento", kind: "health", label: "Cotización salud", amount: health });
  if (healthAdditional > 0) lines.push({ side: "descuento", kind: "health_additional", label: "Adicional Isapre", amount: healthAdditional });
  if (unemployment > 0) lines.push({ side: "descuento", kind: "unemployment", label: "Seguro de cesantía", amount: unemployment });
  lines.push({ side: "descuento", kind: "income_tax", label: "Impuesto único", amount: incomeTax });
  for (const l of regime.lines) {
    if (l.side !== "descuento") continue;
    lines.push({ side: "descuento", kind: l.kind, label: l.label, amount: Math.round(l.amount) });
  }

  let expenseDeductions = 0;
  let payrollSavings = 0;
  let voluntarySavings = 0;
  for (const l of lines) {
    if (l.side !== "descuento") continue;
    if (l.kind === "pension") {
      // Never more than the line (a line below the mandatory 10 % has no commission), as there.
      const saving = Math.min(l.amount, splitPensionLine(l.amount, taxableBase).mandatory);
      payrollSavings += saving;
      expenseDeductions += l.amount - saving;
      continue;
    }
    const destination = PAYSLIP_SAVINGS_DESTINATION_BY_KIND[l.kind];
    if (destination === "payroll_account") payrollSavings += l.amount;
    else if (destination === "voluntary_account") voluntarySavings += l.amount;
    else if (PAYSLIP_EXPENSE_CATEGORY_BY_KIND[l.kind] != null) expenseDeductions += l.amount;
    else throw new Error(`simulated payslip: the deduction «${l.label}» (${l.kind}) is neither spending nor saving`);
  }

  const gross = lines.filter((l) => l.side === "haber").reduce((s, l) => s + l.amount, 0);
  const deductions = lines.filter((l) => l.side === "descuento").reduce((s, l) => s + l.amount, 0);
  if (expenseDeductions + payrollSavings + voluntarySavings !== deductions) {
    throw new Error(`simulated payslip: deductions ${deductions} ≠ expenses + savings ${expenseDeductions + payrollSavings + voluntarySavings}`);
  }
  return {
    period_month: periodMonth,
    pay_day: payDay,
    lines,
    gross,
    deductions,
    net: gross - deductions,
    expense_deductions: expenseDeductions,
    payroll_savings: payrollSavings,
    voluntary_savings: voluntarySavings,
  };
}
