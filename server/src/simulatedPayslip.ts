/**
 * The ONE payslip an employer is expected to print for a month, from the contract values of the
 * declared income regimes (`income_regimes`, `incomeRegimes.ts`) of that employer that pay days of
 * the month, and the month's legal parameters. Pure: the caller hands in the segments (each regime
 * with the days of the month it pays, `daysPaid`, on the 30-day payroll month: 30 on a full month;
 * ordered by start, so the LAST segment is the contract in force at pay day), the parameters row
 * (`payroll_parameters`), the month's minimum wage (the newest stored one on or before the month),
 * the UF of the pay day and the pay day itself.
 *
 * Two regimes of one employer in one month (a fixed term ending on the 7th, an indefinite contract
 * from the 8th) are one payslip, never two: the employer prints one document for the month, so the
 * gratification cap, the UF caps and the income-tax brackets apply once to the month's totals. The
 * caller works the days out per payslip (each segment at most 30 − the earlier ones'), so they add
 * up to at most 30; more is asserted.
 *
 * Earnings per segment, prorated by its days ÷ 30 (the payroll month): the base salary and each
 * extra haber (rounded per line); lines of the same side, kind, label and taxable flag from different
 * segments are summed into one line (the base salary is one «Sueldo base» line). An amount the
 * previous segment carried unchanged (the base, a merged haber line, the plan in pesos) is prorated
 * on the cumulative days instead — round(v × days through the segment ÷ 30) − round(v × days before
 * it ÷ 30) —, so one salary split over the whole month is its full-month figure to the peso; a
 * changed amount is rounded per segment. Then, once:
 * - the legal gratification = min(round(25 % × Σ prorated base of the segments with legal
 *   gratification), the FULL monthly cap round(4,75 × minimum wage ÷ 12)); none when no segment has
 *   it (and then no minimum wage is needed: a missing one is `no_minimum_wage` only when it is);
 * - taxable pay = the base, the gratification and the taxable extra haberes;
 * - the capped base = min(taxable pay, round(pension cap UF × UF)) — the UF caps are never prorated;
 * - AFP = round(base × the worker rate / 100) of the LAST segment's fund (the contract at pay day);
 * - health = the legal 7 % of the base, plus `health_additional` = max(0, Σ over the segments with
 *   an Isapre plan of round(plan in pesos × days ÷ 30) − the legal 7 %) — an estimate when a segment
 *   without a plan meets one with a plan (the prorated plan against the whole month's 7 %);
 * - unemployment insurance only for the indefinite segments' share — an estimate: rate ×
 *   min(round(taxable pay × Σ days of indefinite segments ÷ Σ days of all segments), round(the
 *   unemployment cap UF × UF)); the payslip itself apportions by the pay earned under each contract,
 *   which the day share approximates (exact when both contracts pay the same per day); a fixed-term
 *   worker pays none;
 * - income tax = round(iuscTax(iuscTaxableClp(…), UTM, year)) on the month's totals;
 * - then the LAST segment's extra descuentos (an APV, a life insurance; never prorated), and
 *   net = gross − deductions. Net can go below zero only when those fixed descuentos exceed a few
 *   days' pay; nothing clamps it.
 * A one-segment month is exactly the one regime's payslip.
 *
 * The arithmetic is the one `payslipChecks.ts` (`buildClPayslipChecks`) holds real payslips to, so a
 * regime read off a real payslip simulates that payslip's checked figures.
 *
 * Every deduction is classified as `payslipExpenseLines.ts` classifies a real payslip's: the AFP
 * line's mandatory 10 % and the unemployment insurance are payroll savings, its commission and the
 * spending kinds (`PAYSLIP_EXPENSE_CATEGORY_BY_KIND`) are expenses, an APV is a voluntary saving.
 * Labels are the Spanish document text `payslipLineKind` recognises (not UI copy).
 */
import { isHomeCurrency } from "nw-tracker-contracts/dto/apiConstants";
import { gratificationWithMinimumWage, iuscTax, PAYROLL_MONTH_DAYS } from "./legalParameters.js";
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

/** One contract a simulated payslip pays days of (a regime; `regime_id` null for an unsaved preview). */
export type SimulatedPayslipSegment = {
  regime_id: number | null;
  contract_type: "indefinite" | "fixed_term";
  /** Its days of the month, on the 30-day payroll month. */
  days_paid: number;
};

/** The payslip an employer is expected to print for a month, in pesos (whole pesos per line). */
export type SimulatedPayslip = {
  period_month: string;
  /** The expected pay day (the pay-day rule for the month). */
  pay_day: string;
  /** The days of the month paid, Σ of the segments' (30 on a full month). */
  days_paid: number;
  /** The contracts it pays, in start order (one on most months; two on a change of contract). */
  segments: SimulatedPayslipSegment[];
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
 * rate for its AFP in the parameters month used, no parameters at all, no UF for the pay day, no
 * minimum wage stored on or before the month for a legal gratification. The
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

/** One regime of the payslip and the days of the month it pays. */
export type SimulatedSegment = {
  /** The stored regime, or null for an unsaved draft (the form's preview). */
  regimeId: number | null;
  regime: SimulatedRegime;
  /** The days of the month it pays, 1–30 on the 30-day payroll month (`regimeDaysPaid`). */
  daysPaid: number;
};

export type SimulatePayslipInput = {
  /** One employer's regimes paying days of the month, in start order (the last = the contract at pay day). */
  segments: readonly SimulatedSegment[];
  periodMonth: string;
  payDay: string;
  params: PayrollParametersRow;
  /**
   * The month's minimum wage in pesos (the newest stored on or before the month, which may be an
   * older parameters month than `params`); null when none is stored — an error only for a payslip
   * with a legal gratification.
   */
  minimumWage: number | null;
  /** Pesos per UF on the pay day. */
  ufClp: number;
};

/** The Isapre plan's monthly price in pesos on the pay day, unrounded: a plan in pesos as stated, a plan in UF at the day's UF. */
function healthPlanPesos(regime: SimulatedRegime, ufClp: number): number | null {
  if (regime.health_plan_amount == null || regime.health_plan_currency == null) return null;
  if (isHomeCurrency(regime.health_plan_currency)) return regime.health_plan_amount;
  if (regime.health_plan_currency === "uf") return regime.health_plan_amount * ufClp; // convention-ok: an Isapre plan is priced in UF by its contract
  throw new RegimeSimulationError("unsupported_currency", `simulated payslip: a health plan in ${regime.health_plan_currency} — only pesos or UF`);
}

export function simulatePayslip(input: SimulatePayslipInput): SimulatedPayslip {
  const { segments, periodMonth, payDay, params: m, ufClp, minimumWage } = input;
  if (segments.length === 0) throw new Error("simulated payslip: no segment");
  for (const seg of segments) {
    if (!Number.isInteger(seg.daysPaid) || seg.daysPaid < 1 || seg.daysPaid > PAYROLL_MONTH_DAYS) {
      throw new Error(`simulated payslip: ${seg.daysPaid} days paid — a month pays 1 to ${PAYROLL_MONTH_DAYS}`);
    }
  }
  const daysPaid = segments.reduce((s, seg) => s + seg.daysPaid, 0);
  if (daysPaid > PAYROLL_MONTH_DAYS) {
    throw new Error(`simulated payslip: segments pay ${daysPaid} days — one employer's month pays at most ${PAYROLL_MONTH_DAYS}`);
  }
  for (const { regime } of segments) {
    if (!isHomeCurrency(regime.currency)) throw new RegimeSimulationError("unsupported_currency", `simulated payslip: a salary in ${regime.currency} — only pesos are simulated`);
    for (const l of regime.lines) {
      if (!isHomeCurrency(l.currency)) throw new RegimeSimulationError("unsupported_currency", `simulated payslip: the line «${l.label}» in ${l.currency} — only pesos are simulated`);
    }
  }
  if (!(ufClp > 0)) throw new RegimeSimulationError("no_uf", `simulated payslip: no UF for ${payDay}`);
  const year = Number(periodMonth.slice(0, 4));
  const last = segments[segments.length - 1]!.regime;
  // The days of the month before each segment (the segments follow each other in the month).
  const daysBefore = segments.map((_, i) => segments.slice(0, i).reduce((s, seg) => s + seg.daysPaid, 0));
  /**
   * Segment i's share of a monthly amount `v` (module header): days ÷ 30, rounded per segment; when
   * the previous segment carried the same amount (one contract value continued), the share is
   * round(v × days through this segment ÷ 30) − round(v × days before it ÷ 30), so a value unchanged
   * across the month adds up to its full-month figure to the peso.
   */
  const share = (v: number, i: number, previous: number | null | undefined) => {
    const before = daysBefore[i]!;
    const through = before + segments[i]!.daysPaid;
    if (i > 0 && previous === v) return Math.round((v * through) / PAYROLL_MONTH_DAYS) - Math.round((v * before) / PAYROLL_MONTH_DAYS);
    return Math.round((v * segments[i]!.daysPaid) / PAYROLL_MONTH_DAYS);
  };

  const lines: SimulatedPayslipLine[] = [];
  const proratedBases = segments.map((seg, i) => share(seg.regime.base_salary, i, segments[i - 1]?.regime.base_salary));
  const base = proratedBases.reduce((s, b) => s + b, 0);
  lines.push({ side: "haber", kind: "base_salary", label: "Sueldo base", amount: base, taxable: true });
  if (segments.some((seg) => seg.regime.gratification === "legal")) {
    if (minimumWage == null) {
      throw new RegimeSimulationError("no_minimum_wage", `simulated payslip: no minimum wage stored on or before ${periodMonth} — run import:previred-indicators`);
    }
    const legalBase = segments.reduce((s, seg, i) => s + (seg.regime.gratification === "legal" ? proratedBases[i]! : 0), 0);
    lines.push({ side: "haber", kind: "gratification", label: "Gratificación legal", amount: gratificationWithMinimumWage(legalBase, minimumWage), taxable: true });
  }
  // Extra haberes: the n-th line of a (kind, label, taxable) in each segment sums into one line, so a
  // regime's own two equal lines stay two and each is joined by its counterpart in the other contract.
  const haberLines = new Map<string, SimulatedPayslipLine[]>();
  // The amount each (key, occurrence) carried in the previous segment, for `share`.
  let previousAmounts = new Map<string, number>();
  for (const [i, seg] of segments.entries()) {
    const seen = new Map<string, number>();
    const amounts = new Map<string, number>();
    for (const l of seg.regime.lines) {
      if (l.side !== "haber") continue;
      if (l.taxable == null) throw new Error(`simulated payslip: the haber «${l.label}» does not say whether it is taxable`);
      const key = JSON.stringify([l.kind, l.label, l.taxable]);
      const n = seen.get(key) ?? 0;
      seen.set(key, n + 1);
      amounts.set(`${key}#${n}`, l.amount);
      const amount = share(l.amount, i, previousAmounts.get(`${key}#${n}`));
      const same = haberLines.get(key) ?? [];
      const existing = same[n];
      if (existing) {
        existing.amount += amount;
        continue;
      }
      const line: SimulatedPayslipLine = { side: "haber", kind: l.kind, label: l.label, amount, taxable: l.taxable };
      haberLines.set(key, [...same, line]);
      lines.push(line);
    }
    previousAmounts = amounts;
  }
  const taxablePay = lines.filter((l) => l.taxable).reduce((s, l) => s + l.amount, 0);
  const taxableBase = Math.min(taxablePay, Math.round(m.pension_cap_uf * ufClp));

  const rate = m.afp_worker_rates[last.pension_fund];
  if (rate == null) throw new RegimeSimulationError("no_pension_rate", `simulated payslip: no ${last.pension_fund} rate in the ${m.period_month} parameters`);
  const pension = Math.round((taxableBase * rate) / 100);
  const health = legalHealthClp(taxableBase);
  let plan: number | null = null;
  let previousPlan: number | null = null;
  for (const [i, seg] of segments.entries()) {
    const fullPlan = healthPlanPesos(seg.regime, ufClp);
    if (fullPlan != null) plan = (plan ?? 0) + share(fullPlan, i, previousPlan);
    previousPlan = fullPlan;
  }
  const healthAdditional = plan == null ? 0 : Math.max(0, plan - health);
  // The indefinite contracts' share of the month's taxable pay, by days (module header: an estimate).
  const indefiniteDays = segments.filter((seg) => seg.regime.contract_type === "indefinite").reduce((s, seg) => s + seg.daysPaid, 0);
  const unemploymentPay = indefiniteDays === daysPaid ? taxablePay : Math.round((taxablePay * indefiniteDays) / daysPaid);
  const unemployment =
    indefiniteDays > 0 ? Math.round((Math.min(unemploymentPay, Math.round(m.unemployment_cap_uf * ufClp)) * m.afc_worker_rate) / 100) : 0;
  const taxable = iuscTaxableClp({ taxablePay, pension, healthPaid: health + healthAdditional, unemployment, taxableBase });
  const incomeTax = Math.round(iuscTax(taxable, m.utm, year));

  lines.push({ side: "descuento", kind: "pension", label: "AFP", amount: pension });
  lines.push({ side: "descuento", kind: "health", label: "Cotización salud", amount: health });
  if (healthAdditional > 0) lines.push({ side: "descuento", kind: "health_additional", label: "Adicional Isapre", amount: healthAdditional });
  if (unemployment > 0) lines.push({ side: "descuento", kind: "unemployment", label: "Seguro de cesantía", amount: unemployment });
  lines.push({ side: "descuento", kind: "income_tax", label: "Impuesto único", amount: incomeTax });
  // The extra descuentos are the contract's in force at pay day (the last segment's), never prorated.
  for (const l of last.lines) {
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
    days_paid: daysPaid,
    segments: segments.map((seg) => ({ regime_id: seg.regimeId, contract_type: seg.regime.contract_type, days_paid: seg.daysPaid })),
    lines,
    gross,
    deductions,
    net: gross - deductions,
    expense_deductions: expenseDeductions,
    payroll_savings: payrollSavings,
    voluntary_savings: voluntarySavings,
  };
}
