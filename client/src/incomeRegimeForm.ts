/**
 * The income-regime form: its text-field state and the request body it becomes, for either payroll
 * (`jurisdiction`: a Chilean monthly liquidación, or a US W-2 job paid every 14 days). Typed numbers
 * go through `parseNumberInput`; the server checks everything that needs the database or the payroll
 * parameters (the AFP, the line kinds, the EIN's form), and its messages are shown as returned.
 */
import type { IncomeRegimeBody, IncomeRegimeLineBody } from "nw-tracker-contracts/requests/incomeRegimes";
import type { IncomeRegimeDraftDto, IncomeRegimePrefillDto, UsRegimeElectionsDto } from "nw-tracker-contracts/dto";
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
  /** Client-only row identity (the list key); never part of the request body. */
  id: number;
  side: RegimeLineSide;
  kind: string;
  taxable: boolean;
  label: string;
  amountText: string;
  /** The line's currency as stored (a new line is in pesos); an edit sends back what the server sent. */
  currency: string;
}

/** The currency a US W-2 salary is paid in: the US federal payroll's. */
export const US_REGIME_CURRENCY = "usd"; // convention-ok: a US W-2 payroll pays dollars

export type RegimeJurisdiction = "cl" | "us";

export interface RegimeForm {
  jurisdiction: RegimeJurisdiction;
  employerName: string;
  shortName: string;
  /** The employer's RUT (Chile, optional) or EIN (US, required). */
  employerRut: string;
  contractType: "indefinite" | "fixed_term";
  startsOn: string;
  endsOn: string;
  /** Monthly for a Chilean regime, annual for a US one. */
  baseSalaryText: string;
  gratification: "legal" | "none";
  pensionFund: string;
  healthMode: "legal" | "plan";
  healthPlanText: string;
  /** The plan's currency as stored (UF for a new plan; a peso plan stays pesos). */
  healthPlanCurrency: string;
  /** The regime's currency as stored (pesos for Chile, dollars for the US). */
  currency: string;
  lines: RegimeFormLine[];
  /** US only: a pay date of the schedule (every 14 days from it). */
  payAnchorDate: string;
  w4Status: UsRegimeElectionsDto["w4_filing_status"];
  /** US only: rates typed as percents of gross, cafeteria amounts per pay period. */
  k401PctText: string;
  matchPctText: string;
  medicalText: string;
  dentalVisionText: string;
  hsaText: string;
}

/** The form fields an error is shown under (`lines` errors name their row). */
export type RegimeFormField =
  | "employer_name"
  | "short_name"
  | "employer_rut"
  | "pay_anchor_date"
  | "us_elections.retirement_401k_rate"
  | "us_elections.employer_match_rate"
  | "us_elections.medical"
  | "us_elections.dental_vision"
  | "us_elections.hsa"
  | "starts_on"
  | "ends_on"
  | "base_salary"
  | "pension_fund"
  | "health_plan_amount"
  | `lines[${number}].label`
  | `lines[${number}].amount`;

export type RegimeFormErrors = Partial<Record<RegimeFormField, string>>;

export type RegimeFormResult = { ok: true; body: IncomeRegimeBody } | { ok: false; errors: RegimeFormErrors };

export const emptyRegimeForm = (): RegimeForm => ({
  jurisdiction: "cl",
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
  payAnchorDate: "",
  w4Status: "single",
  k401PctText: "0",
  matchPctText: "0",
  medicalText: "0",
  dentalVisionText: "0",
  hsaText: "0",
});

/**
 * The form under another payroll: the employer's name and the dates stay; the salary (monthly pesos
 * vs annual dollars) and the RUT / EIN mean something else there, so they are cleared, and the
 * salary's currency follows.
 */
export function withJurisdiction(form: RegimeForm, jurisdiction: RegimeJurisdiction): RegimeForm {
  if (form.jurisdiction === jurisdiction) return form;
  return {
    ...form,
    jurisdiction,
    currency: jurisdiction === "us" ? US_REGIME_CURRENCY : HOME_CURRENCY,
    baseSalaryText: "",
    employerRut: "",
  };
}

let nextRegimeLineId = 0;

export function newRegimeLine(side: RegimeLineSide): RegimeFormLine {
  return { id: nextRegimeLineId++, side, kind: REGIME_LINE_KINDS[side][0], taxable: side === "haber", label: "", amountText: "", currency: HOME_CURRENCY };
}

/** A line's kind after its side changed: the current one when the side takes it, else the side's first. */
export function kindForSide(side: RegimeLineSide, kind: string): string {
  return (REGIME_LINE_KINDS[side] as readonly string[]).includes(kind) ? kind : REGIME_LINE_KINDS[side][0];
}

/** A rate stored as a fraction of gross, typed as a percent. */
const percentText = (fraction: number) => formatNumberInput(Math.round(fraction * 1_000_000) / 10_000);

/** The form of a stored regime (edit) or of the payslip prefill (new); the prefill may lack the AFP. */
export function regimeToForm(r: IncomeRegimeDraftDto | IncomeRegimePrefillDto): RegimeForm {
  if (r.jurisdiction === "us") {
    const e = r.us_elections;
    return {
      ...emptyRegimeForm(),
      jurisdiction: "us",
      employerName: r.employer_name,
      employerRut: r.employer_rut,
      startsOn: r.starts_on,
      endsOn: r.ends_on ?? "",
      baseSalaryText: formatNumberInput(r.base_salary),
      currency: r.currency,
      payAnchorDate: r.pay_anchor_date,
      w4Status: e.w4_filing_status,
      k401PctText: percentText(e.retirement_401k_rate),
      matchPctText: percentText(e.employer_match_rate),
      medicalText: formatNumberInput(e.medical),
      dentalVisionText: formatNumberInput(e.dental_vision),
      hsaText: formatNumberInput(e.hsa),
    };
  }
  return {
    ...emptyRegimeForm(),
    jurisdiction: "cl",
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
      id: nextRegimeLineId++,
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

/** A typed amount that may be zero (an empty field reads as required): its value, or the message. */
function notNegativeAmount(text: string, t: (key: string) => string): { value: number } | { error: string } {
  const parsed = parseNumberInput(text);
  if (!parsed.ok) return { error: parsed.message };
  if (parsed.value == null) return { error: t("incomeRegime.errors.required") };
  if (!(parsed.value >= 0)) return { error: t("incomeRegime.errors.notNegative") };
  return { value: parsed.value };
}

/** A typed percent between 0 and 100: its value as a fraction of one, or the message. */
function percentFraction(text: string, t: (key: string) => string): { value: number } | { error: string } {
  const amount = notNegativeAmount(text, t);
  if ("error" in amount) return amount;
  if (amount.value > 100) return { error: t("incomeRegime.errors.percent") };
  return { value: Math.round(amount.value * 10_000) / 1_000_000 };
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
  if (form.jurisdiction === "us") return usRegimeFormToBody(form, errors, t);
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

/** A US W-2 form's body: the EIN, the anchor pay date, the annual salary in dollars and the elections. */
function usRegimeFormToBody(form: RegimeForm, errors: RegimeFormErrors, t: (key: string) => string): RegimeFormResult {
  if (form.employerRut.trim() === "") errors.employer_rut = t("incomeRegime.errors.required");
  if (!ISO_DAY.test(form.payAnchorDate)) errors.pay_anchor_date = t("incomeRegime.errors.required");
  const base = positiveAmount(form.baseSalaryText, t);
  if ("error" in base) errors.base_salary = base.error;
  const k401 = percentFraction(form.k401PctText, t);
  if ("error" in k401) errors["us_elections.retirement_401k_rate"] = k401.error;
  const match = percentFraction(form.matchPctText, t);
  if ("error" in match) errors["us_elections.employer_match_rate"] = match.error;
  const medical = notNegativeAmount(form.medicalText, t);
  if ("error" in medical) errors["us_elections.medical"] = medical.error;
  const dental = notNegativeAmount(form.dentalVisionText, t);
  if ("error" in dental) errors["us_elections.dental_vision"] = dental.error;
  const hsa = notNegativeAmount(form.hsaText, t);
  if ("error" in hsa) errors["us_elections.hsa"] = hsa.error;
  if ("error" in base || "error" in k401 || "error" in match || "error" in medical || "error" in dental || "error" in hsa || Object.keys(errors).length > 0) {
    return { ok: false, errors };
  }
  return {
    ok: true,
    body: {
      jurisdiction: "us",
      employer_name: form.employerName.trim(),
      short_name: form.shortName.trim() === "" ? null : form.shortName.trim(),
      employer_rut: form.employerRut.trim(),
      starts_on: form.startsOn,
      ends_on: form.endsOn === "" ? null : form.endsOn,
      pay_anchor_date: form.payAnchorDate,
      base_salary: base.value,
      currency: form.currency,
      us_elections: {
        w4_filing_status: form.w4Status,
        retirement_401k_rate: k401.value,
        employer_match_rate: match.value,
        medical: medical.value,
        dental_vision: dental.value,
        hsa: hsa.value,
      },
    },
  };
}

/** The form field a server message names («pension_fund: …», «lines[1].amount …», «us_elections.hsa …»), or null. */
export function serverErrorField(message: string): RegimeFormField | null {
  const m =
    /^(employer_name|short_name|employer_rut|starts_on|ends_on|pay_anchor_date|base_salary|pension_fund|health_plan_amount|health_plan_currency|us_elections\.(?:retirement_401k_rate|employer_match_rate|medical|dental_vision|hsa)|lines\[\d+\]\.(?:label|amount))\b/.exec(
      message
    );
  if (!m) return null;
  return (m[1] === "health_plan_currency" ? "health_plan_amount" : m[1]) as RegimeFormField;
}

/** An AFP key as its name: «planvital» → «Planvital» (proper names are not translated). */
export function afpDisplayName(key: string): string {
  return key === "" ? "" : key.charAt(0).toUpperCase() + key.slice(1);
}
