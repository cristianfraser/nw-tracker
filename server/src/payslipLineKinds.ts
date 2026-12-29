/**
 * What a printed payslip line is (`payslip_lines.kind`), decided from its side, label and the
 * payslip's jurisdiction at import.
 *
 * The rules are data, one set per jurisdiction (the Chilean one in contracts `payslipLineKinds.ts`): regular
 * expressions over the label without accents, lowercased and without Talana's « (LQ)» suffix, first match wins. A label no
 * rule of its jurisdiction covers refuses its payslip — a US label on a Chilean liquidación as much as
 * an unknown one —, so a new layout or a new line is looked at, never guessed. The two
 * jurisdictions' kinds are disjoint, so a reader can tell a line's jurisdiction by its kind.
 */
import {
  clPayslipLineKind,
  normalizePayslipLabel,
  payslipHaberIsTaxable,
  type ClPayslipLineKind,
} from "nw-tracker-contracts";
import { LEGAL_HEALTH_RATE, MANDATORY_PENSION_RATE } from "./legalParameters.js";

export { payslipHaberIsTaxable, type ClPayslipLineKind };

/** US W-2 pay-stub earnings. */
export const US_PAYSLIP_HABER_KINDS = [
  /** Regular pay: salary or hourly, PTO and holiday pay. */
  "wages",
  /** A bonus: supplemental wages, withheld at the flat rate. */
  "supplemental_bonus",
  /** The value of RSUs that vested: supplemental wages paid in shares (see `rsu_offset`). */
  "rsu",
] as const;

/** US W-2 pay-stub deductions. */
export const US_PAYSLIP_DESCUENTO_KINDS = [
  "federal_income_tax",
  /** Social Security (OASDI), the employee's 6,2 %. */
  "social_security_tax",
  /** Medicare, 1,45 % plus the additional 0,9 %. */
  "medicare_tax",
  /** 401(k) elective deferral before income tax (FICA still applies). */
  "retirement_401k_pretax",
  /** Roth 401(k) deferral, after tax. */
  "retirement_401k_roth",
  /** HSA contribution through the cafeteria plan (before income tax and FICA). */
  "hsa",
  /** Medical insurance premium through the cafeteria plan (before income tax and FICA). */
  "health_premium",
  /** Dental and vision premiums through the cafeteria plan (before income tax and FICA). */
  "dental_vision",
  /** The vested RSUs' value delivered as shares, not cash: it offsets `rsu` so net pay is cash. */
  "rsu_offset",
] as const;

/** US W-2 pay-stub memo lines: printed, neither paid nor withheld (side `memo`, outside the sums). */
export const US_PAYSLIP_MEMO_KINDS = [
  /** The employer's 401(k) match, deposited into the plan beside the employee's deferrals. */
  "employer_401k_match",
] as const;

export type PayrollJurisdiction = "cl" | "us";
export type PayslipLineSide = "haber" | "descuento" | "memo";

export type UsPayslipLineKind =
  | (typeof US_PAYSLIP_HABER_KINDS)[number]
  | (typeof US_PAYSLIP_DESCUENTO_KINDS)[number]
  | (typeof US_PAYSLIP_MEMO_KINDS)[number];
export type PayslipLineKind = ClPayslipLineKind | UsPayslipLineKind;

type Rule = { side: PayslipLineSide; pattern: RegExp; kind: PayslipLineKind };

/** US pay-stub labels (ADP / Gusto / Workday wording), lowercased. */
const US_RULES: readonly Rule[] = [
  { side: "haber", pattern: /^(regular( pay| earnings| salary)?|salary|wages|hourly|overtime|pto|holiday( pay)?|vacation( pay)?)$/, kind: "wages" },
  { side: "haber", pattern: /^(annual |spot |sign[- ]on |performance )?bonus$/, kind: "supplemental_bonus" },
  { side: "haber", pattern: /^rsu( vest| income| gain)?$/, kind: "rsu" },

  { side: "descuento", pattern: /^(federal income tax|federal withholding|fed(eral)? (income )?tax|fit|fitw)$/, kind: "federal_income_tax" },
  { side: "descuento", pattern: /^(social security( tax)?|oasdi|fica[ -]+(social security|oasdi))$/, kind: "social_security_tax" },
  { side: "descuento", pattern: /^(medicare( tax)?|fica[ -]+medicare)$/, kind: "medicare_tax" },
  { side: "descuento", pattern: /^(roth 401\(?k\)?|401\(?k\)? roth)$/, kind: "retirement_401k_roth" },
  { side: "descuento", pattern: /^401\(?k\)?( pre-?tax)?$/, kind: "retirement_401k_pretax" },
  { side: "descuento", pattern: /^hsa( contribution)?$/, kind: "hsa" },
  { side: "descuento", pattern: /^(medical|health)( insurance)?( premium)?$/, kind: "health_premium" },
  { side: "descuento", pattern: /^(dental|vision|dental and vision|dental & vision)( insurance)?( premium)?$/, kind: "dental_vision" },
  { side: "descuento", pattern: /^rsu (offset|shares delivered|stock delivered)$/, kind: "rsu_offset" },

  { side: "memo", pattern: /^(401\(?k\)? )?employer match$|^er 401\(?k\)? match$/, kind: "employer_401k_match" },
];

/** A printed line of no kind the rules know: its payslip is not booked until one covers the label. */
export class UnknownPayslipLineError extends Error {}

export function payslipLineKind(side: PayslipLineSide, label: string, jurisdiction: PayrollJurisdiction): PayslipLineKind {
  if (side === "memo" && jurisdiction === "cl") throw new Error(`payslip line: a memo line («${label}») on a Chilean payslip`);
  const norm = normalizePayslipLabel(label);
  const kind = jurisdiction === "us" ? US_RULES.find((r) => r.side === side && r.pattern.test(norm))?.kind : side === "memo" ? null : clPayslipLineKind(side, label);
  if (!kind) {
    throw new UnknownPayslipLineError(`the app has no ${jurisdiction} kind for the ${side} «${label}»`);
  }
  return kind;
}

/** The legal health contribution: 7 % of the (capped) taxable base. */
export function legalHealthClp(taxableBase: number): number {
  return Math.round(LEGAL_HEALTH_RATE * taxableBase);
}

/** Health paid that counts against the impuesto único: up to the legal contribution. */
export function deductibleHealthClp(healthPaid: number, taxableBase: number): number {
  return Math.min(healthPaid, legalHealthClp(taxableBase));
}

/**
 * The month's amount the impuesto único is computed on: taxable pay less the AFP line, health up
 * to the legal 7 % and the unemployment line (the worker's social-security contributions).
 */
export function iuscTaxableClp(p: { taxablePay: number; pension: number; healthPaid: number; unemployment: number; taxableBase: number }): number {
  return p.taxablePay - p.pension - deductibleHealthClp(p.healthPaid, p.taxableBase) - p.unemployment;
}

/**
 * The printed AFP line split into the mandatory contribution (10 % of the payslip's taxable base,
 * already capped on the payslip) and the AFP's commission (the rest).
 */
export function splitPensionLine(pensionAmount: number, taxableBase: number): { mandatory: number; commission: number } {
  const mandatory = Math.round(taxableBase * MANDATORY_PENSION_RATE);
  return { mandatory, commission: pensionAmount - mandatory };
}

/**
 * The expense category of a deduction that is spending (`payslipExpenseLines.ts`): health, the
 * Isapre top-up and life insurance «Salud», taxes «Impuestos», a transfer fee «Comisiones». The
 * AFP line's commission part is «Comisiones AFP» (`PAYSLIP_PENSION_COMMISSION_CATEGORY`).
 */
export const PAYSLIP_EXPENSE_CATEGORY_BY_KIND: Partial<Record<PayslipLineKind, string>> = {
  health: "healthcare",
  health_additional: "healthcare",
  life_insurance: "healthcare",
  income_tax: "taxes",
  transfer_fee: "fees",
  federal_income_tax: "taxes",
  social_security_tax: "taxes",
  medicare_tax: "taxes",
  health_premium: "healthcare",
  dental_vision: "healthcare",
};

/** The category of the AFP line's commission (the line less the mandatory 10 %). */
export const PAYSLIP_PENSION_COMMISSION_CATEGORY = "pension_fees";

/**
 * Where a payslip's savings deduction went: an account only payroll funds (the AFP, the AFC, a
 * 401(k), an HSA: `PAYROLL_FUNDED_KINDS`, whose inflows never pass through checking) or a voluntary
 * pension account (an APV, which checking can fund too, so its deposits are ordinary ones).
 */
export type PayslipSavingsDestination = "payroll_account" | "voluntary_account";

/** The savings deductions by kind (of the AFP line, only its mandatory 10 % part). */
export const PAYSLIP_SAVINGS_DESTINATION_BY_KIND: Partial<Record<PayslipLineKind, PayslipSavingsDestination>> = {
  pension: "payroll_account",
  unemployment: "payroll_account",
  retirement_401k_pretax: "payroll_account",
  retirement_401k_roth: "payroll_account",
  hsa: "payroll_account",
  voluntary_pension: "voluntary_account",
};
