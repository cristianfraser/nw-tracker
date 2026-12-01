/**
 * The income-regime form: its text-field state and the request body it becomes. Typed numbers go
 * through `parseNumberInput`; the server checks everything that needs the database or the payroll
 * parameters (the AFP, the line kinds), and its messages are shown as returned.
 */
import type { ClIncomeRegimeBody, IncomeRegimeLineBody } from "nw-tracker-contracts/requests/incomeRegimes";
import type { ClIncomeRegimeDraftDto, IncomeRegimePrefillDto } from "nw-tracker-contracts/dto";
import { HOME_CURRENCY } from "nw-tracker-contracts/dto/apiConstants";
import { formatNumberInput, parseNumberInput } from "./format";

/** A payroll month counts 30 days; a start or end month pays fewer (`days_paid`). */
export const FULL_PAYROLL_MONTH_DAYS = 30;

/** The contracts of a simulated payslip in order, «7 days fixed term + 23 days indefinite»; null for a single contract. */
export function payslipSegmentsNote(
  t: (key: string, opts?: Record<string, unknown>) => string,
  segments: readonly { contract_type: "indefinite" | "fixed_term"; days_paid: number }[],
): string | null {
  if (segments.length < 2) return null;
  return segments.map((s) => t(`incomeRegime.segmentDays.${s.contract_type}`, { days: s.days_paid })).join(" + ");
}

/** A regime is the group's last when it is the contract in force at pay day (the last segment's regime). */
export function isLastSegmentRegime(segments: readonly { regime_id: number | null }[], regimeId: number): boolean {
  return segments.length === 0 || segments[segments.length - 1].regime_id === regimeId;
}

/** A new health plan is priced in UF, as an Isapre contract states it. */
export const DEFAULT_HEALTH_PLAN_CURRENCY = "uf"; // convention-ok: an Isapre plan is priced in UF by its contract

/** The extra-line kinds each side takes (the server's `LINE_KINDS`, `incomeRegimes.ts`). */
export const REGIME_LINE_KINDS = {
  haber: ["bonus", "allowance", "life_insurance_benefit"],
  descuento: ["voluntary_pension", "life_insurance"],
} as const;

export type RegimeLineSide = keyof typeof REGIME_LINE_KINDS;

export interface RegimeFormLine {
  side: RegimeLineSide;
  kind: string;
  taxable: boolean;
  label: string;
  amountText: string;
  /** The line's currency as stored (a new line is in pesos); an edit sends back what the server sent. */
  currency: string;
}

export interface RegimeForm {
  employerName: string;
  shortName: string;
  employerRut: string;
  contractType: "indefinite" | "fixed_term";
  startsOn: string;
  endsOn: string;
  baseSalaryText: string;
  gratification: "legal" | "none";
  pensionFund: string;
  healthMode: "legal" | "plan";
  healthPlanText: string;
  /** The plan's currency as stored (UF for a new plan; a peso plan stays pesos). */
  healthPlanCurrency: string;
  /** The regime's currency as stored (pesos). */
  currency: string;
  lines: RegimeFormLine[];
}

/** The form fields an error is shown under (`lines` errors name their row). */
export type RegimeFormField =
  | "employer_name"
  | "short_name"
  | "starts_on"
  | "ends_on"
  | "base_salary"
  | "pension_fund"
  | "health_plan_amount"
  | `lines[${number}].label`
  | `lines[${number}].amount`;

export type RegimeFormErrors = Partial<Record<RegimeFormField, string>>;

export type RegimeFormResult = { ok: true; body: ClIncomeRegimeBody } | { ok: false; errors: RegimeFormErrors };

export const emptyRegimeForm = (): RegimeForm => ({
  employerName: "",
  shortName: "",
  employerRut: "",
  contractType: "indefinite",
  startsOn: "",
  endsOn: "",
  baseSalaryText: "",
  gratification: "legal",
  pensionFund: "",
  healthMode: "legal",
  healthPlanText: "",
  healthPlanCurrency: DEFAULT_HEALTH_PLAN_CURRENCY,
  currency: HOME_CURRENCY,
  lines: [],
});

export function newRegimeLine(side: RegimeLineSide): RegimeFormLine {
  return { side, kind: REGIME_LINE_KINDS[side][0], taxable: side === "haber", label: "", amountText: "", currency: HOME_CURRENCY };
}

/** A line's kind after its side changed: the current one when the side takes it, else the side's first. */
export function kindForSide(side: RegimeLineSide, kind: string): string {
  return (REGIME_LINE_KINDS[side] as readonly string[]).includes(kind) ? kind : REGIME_LINE_KINDS[side][0];
}

/** The form of a stored regime (edit) or of the payslip prefill (new); the prefill may lack the AFP. */
export function regimeToForm(r: ClIncomeRegimeDraftDto | IncomeRegimePrefillDto): RegimeForm {
  return {
    employerName: r.employer_name,
    shortName: r.short_name ?? "",
    employerRut: r.employer_rut ?? "",
    contractType: r.contract_type,
    startsOn: r.starts_on,
    endsOn: r.ends_on ?? "",
    baseSalaryText: formatNumberInput(r.base_salary),
    gratification: r.gratification,
    pensionFund: r.pension_fund ?? "",
    healthMode: r.health_plan_amount == null ? "legal" : "plan",
    healthPlanText: r.health_plan_amount == null ? "" : formatNumberInput(r.health_plan_amount),
    healthPlanCurrency: r.health_plan_currency ?? DEFAULT_HEALTH_PLAN_CURRENCY,
    currency: r.currency,
    lines: r.lines.map((l) => ({
      side: l.side,
      kind: l.kind,
      taxable: l.taxable ?? false,
      label: l.label,
      amountText: formatNumberInput(l.amount),
      currency: l.currency,
    })),
  };
}

/** A required positive typed amount: its value, or the message. */
function positiveAmount(text: string, t: (key: string) => string): { value: number } | { error: string } {
  const parsed = parseNumberInput(text);
  if (!parsed.ok) return { error: parsed.message };
  if (parsed.value == null) return { error: t("incomeRegime.errors.required") };
  if (!(parsed.value > 0)) return { error: t("incomeRegime.errors.positive") };
  return { value: parsed.value };
}

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

/** The request body of a form, or the per-field messages of what the form itself can tell. */
export function regimeFormToBody(form: RegimeForm, t: (key: string) => string): RegimeFormResult {
  const errors: RegimeFormErrors = {};
  if (form.employerName.trim() === "") errors.employer_name = t("incomeRegime.errors.required");
  if (!ISO_DAY.test(form.startsOn)) errors.starts_on = t("incomeRegime.errors.required");
  if (form.endsOn !== "" && !ISO_DAY.test(form.endsOn)) {
    errors.ends_on = t("incomeRegime.errors.date");
  }
  if (form.pensionFund.trim() === "") errors.pension_fund = t("incomeRegime.errors.required");

  const base = positiveAmount(form.baseSalaryText, t);
  if ("error" in base) errors.base_salary = base.error;

  let planAmount: number | null = null;
  if (form.healthMode === "plan") {
    const plan = positiveAmount(form.healthPlanText, t);
    if ("error" in plan) errors.health_plan_amount = plan.error;
    else planAmount = plan.value;
  }

  const lines: IncomeRegimeLineBody[] = [];
  form.lines.forEach((l, i) => {
    if (l.label.trim() === "") errors[`lines[${i}].label`] = t("incomeRegime.errors.required");
    const amount = positiveAmount(l.amountText, t);
    if ("error" in amount) {
      errors[`lines[${i}].amount`] = amount.error;
      return;
    }
    lines.push({
      side: l.side,
      kind: l.kind,
      taxable: l.side === "haber" ? l.taxable : null,
      label: l.label.trim(),
      amount: amount.value,
      currency: l.currency,
    });
  });

  if ("error" in base || Object.keys(errors).length > 0) return { ok: false, errors };
  return {
    ok: true,
    body: {
      jurisdiction: "cl",
      employer_name: form.employerName.trim(),
      short_name: form.shortName.trim() === "" ? null : form.shortName.trim(),
      employer_rut: form.employerRut.trim() === "" ? null : form.employerRut.trim(),
      starts_on: form.startsOn,
      ends_on: form.endsOn === "" ? null : form.endsOn,
      contract_type: form.contractType,
      base_salary: base.value,
      currency: form.currency,
      gratification: form.gratification,
      pension_fund: form.pensionFund.trim().toLowerCase(),
      health_plan_amount: planAmount,
      health_plan_currency: planAmount == null ? null : form.healthPlanCurrency,
      lines,
    },
  };
}

/** The form field a server message names («pension_fund: …», «lines[1].amount …»), or null. */
export function serverErrorField(message: string): RegimeFormField | null {
  const m =
    /^(employer_name|short_name|starts_on|ends_on|base_salary|pension_fund|health_plan_amount|health_plan_currency|lines\[\d+\]\.(?:label|amount))\b/.exec(
      message
    );
  if (!m) return null;
  return (m[1] === "health_plan_currency" ? "health_plan_amount" : m[1]) as RegimeFormField;
}

/** An AFP key as its name: «planvital» → «Planvital» (proper names are not translated). */
export function afpDisplayName(key: string): string {
  return key === "" ? "" : key.charAt(0).toUpperCase() + key.slice(1);
}
