/**
 * US federal law the app computes payroll and the 1040 with, by tax year: the income-tax brackets
 * and standard deduction per filing status, FICA (the Social Security wage base and rate, Medicare
 * and its additional 0,9 %), the 401(k), HSA and IRA limits with the Roth IRA phase-out, the
 * supplemental-wage flat rates, and Pub. 15-T's percentage method for a 2020-or-later Form W-4.
 * A leaf module (no imports), the sibling of `legalParameters.ts`: a year it does not list throws
 * (refresh it each January, when the IRS and the SSA have published the new year). No document
 * imports these figures, so there is no table for them.
 *
 * Sources: the IRS revenue procedures with the inflation adjustments (Rev. Proc. 2023-34 for 2024,
 * 2024-40 for 2025, 2025-32 for 2026), the One Big Beautiful Bill Act (P.L. 119-21; the 2025
 * standard deduction), the SSA's yearly wage-base notices, IRS notices for the retirement limits
 * (2023-75, 2024-80, 2025-67) and the HSA revenue procedures (2023-23, 2024-25, 2025-19), and
 * Pub. 15-T of each year for the withholding tables.
 *
 * The 2025 figures the 1040 draft uses were checked against the FINAL 2025 Form 1040 and its
 * instructions on 2026-11-10 (irs.gov `f1040.pdf` «Form 1040 (2025)», `i1040gi.pdf`): the form's
 * margin and the instructions' «What's New» print the standard deduction «$15,750–Single or
 * Married filing separately», «$31,500–Married filing jointly or Qualifying surviving spouse»;
 * the «2025 Tax Computation Worksheet—Line 16» prints the bracket edges above $100.000 (Single
 * 103,350 / 197,300 / 250,525 / 626,350; joint 206,700 / 394,600 / 501,050 / 751,600) and the
 * 2025 Tax Table reproduces the lower ones (single 12,000–12,050 → $1,205; 48,500–48,550 →
 * $5,590; joint 24,000–24,050 → $2,406; 97,000–97,050 → $11,174, each the brackets' tax on the
 * row's midpoint); the Tax Table's rows are 0–5, 5–15, 15–25, then $25 wide through 2,975–3,000
 * and $50 from 3,000; «If your taxable income is less than $100,000, you must use the Tax Table»;
 * the Instructions for Form 8959 (2025) keep the additional Medicare thresholds (Single $200,000,
 * Married filing jointly $250,000). The 2025 Pub. 15-T withholding deduction (15,000) was not
 * re-read then and stands as entered.
 *
 * The capital-gain edges, the capital-loss limit and the NIIT figures follow
 * `docs/us-1040-readings.md` §9–§10 (Rev. Procs. 2023-34 / 2024-40 §3.12, §1211(b), §1411(b)).
 *
 * Amounts are dollars; rates are fractions (0.062 = 6,2 %).
 */

import { roundToCurrency } from "./displayUnits.js";

export type UsFilingStatus = "single" | "married_jointly";
export const US_FILING_STATUSES: readonly UsFilingStatus[] = ["single", "married_jointly"];

/** A tax bracket: income above the previous bracket's `upTo` and up to this one is taxed at `rate`. */
export type UsBracket = { upTo: number; rate: number };

export type UsTaxYearParameters = {
  /** The 1040's brackets on taxable income. */
  brackets: Record<UsFilingStatus, readonly UsBracket[]>;
  /** The 1040's standard deduction. */
  standardDeduction: Record<UsFilingStatus, number>;
  /**
   * The standard deduction Pub. 15-T's percentage-method tables were built with. It differs from
   * the 1040's in 2025: the One Big Beautiful Bill Act raised the 2025 standard deduction in July
   * 2025, and the IRS left that year's withholding tables as published.
   */
  withholdingStandardDeduction: Record<UsFilingStatus, number>;
  socialSecurityWageBase: number;
  /** Social Security, the employee's share (the employer pays the same). */
  socialSecurityRate: number;
  /** Medicare, the employee's share (the employer pays the same). */
  medicareRate: number;
  /** Additional Medicare tax, employee only, withheld on an employer's wages above the threshold. */
  additionalMedicareRate: number;
  /** The employer withholds the additional Medicare tax on wages it pays above this in the year, whatever the filing status. */
  additionalMedicareWithholdingThreshold: number;
  /** Form 8959: the additional Medicare tax is owed on the year's Medicare wages above this, by filing status (not indexed). */
  additionalMedicareThreshold: Record<UsFilingStatus, number>;
  /** 401(k) elective deferrals (pre-tax + Roth) a person may make in the year. */
  elective401kLimit: number;
  /** The catch-up deferral allowed from age 50. */
  elective401kCatchUp: number;
  hsaLimit: { self: number; family: number };
  /** The HSA catch-up from age 55. */
  hsaCatchUp: number;
  iraLimit: number;
  iraCatchUp: number;
  /** Roth IRA contributions phase out over this modified-AGI range. */
  rothIraPhaseOut: Record<UsFilingStatus, { from: number; to: number }>;
  /** The optional flat rate on supplemental wages (bonus, RSU vest) up to $1M in the year … */
  supplementalRate: number;
  /** … and the mandatory one on what exceeds it. */
  supplementalRateAboveMillion: number;
  /**
   * The Qualified Dividends and Capital Gain Tax Worksheet's edges on taxable income: qualified
   * dividends and net capital gain are taxed at 0 % up to `zeroUpTo`, 15 % up to `fifteenUpTo`,
   * 20 % above (worksheet lines 6 and 13).
   */
  capitalGainBrackets: Record<UsFilingStatus, { zeroUpTo: number; fifteenUpTo: number }>;
  /** Schedule D line 21: a net capital loss is deducted up to this a year (§1211(b); not indexed), the rest carried. */
  capitalLossLimit: number;
  /** Form 8960: the net investment income tax rate and its MAGI threshold by filing status (§1411(b); not indexed). */
  niitRate: number;
  niitThreshold: Record<UsFilingStatus, number>;
};

const TCJA_RATES = [0.1, 0.12, 0.22, 0.24, 0.32, 0.35, 0.37] as const;

function brackets(thresholds: readonly number[]): readonly UsBracket[] {
  if (thresholds.length !== TCJA_RATES.length - 1) throw new Error("US brackets: six thresholds expected");
  return TCJA_RATES.map((rate, i) => ({ upTo: thresholds[i] ?? Infinity, rate }));
}

/** Form W-4 (2020 or later), Step 2 unchecked: Worksheet 1A line 1g, subtracted before the annual table. */
export const W4_LINE_1G: Record<UsFilingStatus, number> = { single: 8_600, married_jointly: 12_900 };

const SHARED_FICA = {
  socialSecurityRate: 0.062,
  medicareRate: 0.0145,
  additionalMedicareRate: 0.009,
  additionalMedicareWithholdingThreshold: 200_000,
  additionalMedicareThreshold: { single: 200_000, married_jointly: 250_000 },
  supplementalRate: 0.22,
  supplementalRateAboveMillion: 0.37,
  capitalLossLimit: 3_000,
  niitRate: 0.038,
  niitThreshold: { single: 200_000, married_jointly: 250_000 },
} as const;

export const US_TAX_YEARS: Readonly<Record<number, UsTaxYearParameters>> = {
  2024: {
    brackets: {
      single: brackets([11_600, 47_150, 100_525, 191_950, 243_725, 609_350]),
      married_jointly: brackets([23_200, 94_300, 201_050, 383_900, 487_450, 731_200]),
    },
    standardDeduction: { single: 14_600, married_jointly: 29_200 },
    withholdingStandardDeduction: { single: 14_600, married_jointly: 29_200 },
    socialSecurityWageBase: 168_600,
    ...SHARED_FICA,
    elective401kLimit: 23_000,
    elective401kCatchUp: 7_500,
    hsaLimit: { self: 4_150, family: 8_300 },
    hsaCatchUp: 1_000,
    iraLimit: 7_000,
    iraCatchUp: 1_000,
    rothIraPhaseOut: { single: { from: 146_000, to: 161_000 }, married_jointly: { from: 230_000, to: 240_000 } },
    // Rev. Proc. 2023-34 §3.12 (docs/us-1040-readings.md §9).
    capitalGainBrackets: { single: { zeroUpTo: 47_025, fifteenUpTo: 518_900 }, married_jointly: { zeroUpTo: 94_050, fifteenUpTo: 583_750 } },
  },
  2025: {
    brackets: {
      single: brackets([11_925, 48_475, 103_350, 197_300, 250_525, 626_350]),
      married_jointly: brackets([23_850, 96_950, 206_700, 394_600, 501_050, 751_600]),
    },
    standardDeduction: { single: 15_750, married_jointly: 31_500 },
    withholdingStandardDeduction: { single: 15_000, married_jointly: 30_000 },
    socialSecurityWageBase: 176_100,
    ...SHARED_FICA,
    elective401kLimit: 23_500,
    elective401kCatchUp: 7_500,
    hsaLimit: { self: 4_300, family: 8_550 },
    hsaCatchUp: 1_000,
    iraLimit: 7_000,
    iraCatchUp: 1_000,
    rothIraPhaseOut: { single: { from: 150_000, to: 165_000 }, married_jointly: { from: 236_000, to: 246_000 } },
    // Rev. Proc. 2024-40 §3.12; the 2025 worksheet prints lines 6 and 13 (docs/us-1040-readings.md §9).
    capitalGainBrackets: { single: { zeroUpTo: 48_350, fifteenUpTo: 533_400 }, married_jointly: { zeroUpTo: 96_700, fifteenUpTo: 600_050 } },
  },
  2026: {
    brackets: {
      single: brackets([12_400, 50_400, 105_700, 201_775, 256_225, 640_600]),
      married_jointly: brackets([24_800, 100_800, 211_400, 403_550, 512_450, 768_700]),
    },
    standardDeduction: { single: 16_100, married_jointly: 32_200 },
    // provisional: Pub. 15-T (2026) assumed built on the 1040's 2026 standard deduction, as every year but 2025.
    withholdingStandardDeduction: { single: 16_100, married_jointly: 32_200 },
    socialSecurityWageBase: 184_500,
    ...SHARED_FICA,
    elective401kLimit: 24_500,
    elective401kCatchUp: 8_000,
    hsaLimit: { self: 4_400, family: 8_750 },
    hsaCatchUp: 1_000,
    iraLimit: 7_500,
    iraCatchUp: 1_100,
    rothIraPhaseOut: { single: { from: 153_000, to: 168_000 }, married_jointly: { from: 242_000, to: 252_000 } },
    // provisional: Rev. Proc. 2025-32 as entered, not re-read against the 2026 worksheet.
    capitalGainBrackets: { single: { zeroUpTo: 49_450, fifteenUpTo: 545_500 }, married_jointly: { zeroUpTo: 98_900, fifteenUpTo: 613_700 } },
  },
  // Rev. Proc. 2026-35 (brackets §3.01 Tables 1 and 3, capital gains §3.03, standard deduction
  // §3.15); SSA, Cost-of-Living Increase and Other Determinations for 2027 (Federal Register,
  // 2026-10-26: the contribution and benefit base); IRS Notice 2026-66 / IR-2026-136 (401(k), IRA,
  // Roth IRA phase-out); Rev. Proc. 2026-24 §3 (HSA).
  2027: {
    brackets: {
      single: brackets([12_800, 52_025, 109_125, 208_325, 264_550, 661_375]),
      married_jointly: brackets([25_600, 104_050, 218_250, 416_650, 529_100, 793_650]),
    },
    standardDeduction: { single: 16_600, married_jointly: 33_200 },
    // provisional: Pub. 15-T (2027) is not out yet (its 2026 edition was current on 2026-12-01);
    // assumed built on the 1040's 2027 standard deduction, as every year but 2025.
    withholdingStandardDeduction: { single: 16_600, married_jointly: 33_200 },
    socialSecurityWageBase: 192_300,
    ...SHARED_FICA,
    elective401kLimit: 25_500,
    elective401kCatchUp: 8_500,
    hsaLimit: { self: 4_500, family: 9_000 },
    hsaCatchUp: 1_000,
    iraLimit: 7_500,
    iraCatchUp: 1_100,
    rothIraPhaseOut: { single: { from: 158_000, to: 173_000 }, married_jointly: { from: 250_000, to: 260_000 } },
    capitalGainBrackets: { single: { zeroUpTo: 51_050, fifteenUpTo: 563_200 }, married_jointly: { zeroUpTo: 102_100, fifteenUpTo: 633_600 } },
  },
};

/** The year's parameters; throws for a year the table does not list. */
export function usTaxYear(year: number): UsTaxYearParameters {
  const p = US_TAX_YEARS[year];
  if (!p) throw new Error(`US legal parameters: no figures for ${year} — add the year to usLegalParameters.ts`);
  return p;
}

/** Tax by the brackets on a taxable amount, unrounded (0 for 0 or less). */
export function usBracketTax(taxable: number, table: readonly UsBracket[]): number {
  if (taxable <= 0) return 0;
  let tax = 0;
  let floor = 0;
  for (const b of table) {
    if (taxable <= floor) break;
    tax += (Math.min(taxable, b.upTo) - floor) * b.rate;
    floor = b.upTo;
  }
  return tax;
}

/** The 1040's regular income tax on taxable income (after the deduction), unrounded. */
export function usIncomeTax(taxableIncome: number, status: UsFilingStatus, year: number): number {
  return usBracketTax(taxableIncome, usTaxYear(year).brackets[status]);
}

/** The 1040 instructions' Tax Table covers taxable income below this; above it, the Tax Computation Worksheet. */
export const US_TAX_TABLE_CEILING = 100_000;
/** The Tax Table's rows are $25 wide below this and $50 wide from it (the first rows: 0–5, 5–15, 15–25). */
const US_TAX_TABLE_NARROW_ROWS_BELOW = 3_000;

/**
 * Line 16 of the 1040 on taxable income (line 15, whole dollars), as the instructions compute it:
 * below {@link US_TAX_TABLE_CEILING} the Tax Table — the brackets' tax on the midpoint of the
 * income's row, rounded to the dollar — and from it the Tax Computation Worksheet (the brackets
 * on the exact amount), rounded to the dollar. 0 for 0 or less.
 */
export function usForm1040Tax(taxableIncome: number, status: UsFilingStatus, year: number): number {
  const table = usTaxYear(year).brackets[status];
  if (taxableIncome <= 0) return 0;
  if (taxableIncome >= US_TAX_TABLE_CEILING) return Math.round(usBracketTax(taxableIncome, table));
  let midpoint: number;
  if (taxableIncome < 5) return 0;
  else if (taxableIncome < 15) midpoint = 10;
  else if (taxableIncome < 25) midpoint = 20;
  else {
    const width = taxableIncome < US_TAX_TABLE_NARROW_ROWS_BELOW ? 25 : 50;
    midpoint = Math.floor(taxableIncome / width) * width + width / 2;
  }
  return Math.round(usBracketTax(midpoint, table));
}

/** Pay periods a year. */
export const US_PAY_PERIODS_PER_YEAR = { biweekly: 26, semi_monthly: 24 } as const;
export type UsPayFrequency = keyof typeof US_PAY_PERIODS_PER_YEAR;

function cents(x: number): number {
  return roundToCurrency(x, "usd"); // convention-ok: US tax figures are dollars by law
}

/**
 * Pub. 15-T's percentage method for automated payroll (Worksheet 1A) on one period's wages subject
 * to federal withholding, for a 2020-or-later Form W-4 with only Step 1(c) filled (Step 2
 * unchecked, no Step 3 credits, no Step 4 adjustments): wages × periods, less the line-1g amount,
 * through the annual table (the brackets shifted by the withholding standard deduction less line
 * 1g), divided back by the periods. Rounded to the cent (Pub. 15-T lets the employer round to the
 * dollar). Unknown years throw.
 */
export function usPercentageMethodWithholding(periodWages: number, frequency: UsPayFrequency, status: UsFilingStatus, year: number): number {
  const p = usTaxYear(year);
  const periods = US_PAY_PERIODS_PER_YEAR[frequency];
  const adjustedAnnual = periodWages * periods - W4_LINE_1G[status];
  const tableStart = p.withholdingStandardDeduction[status] - W4_LINE_1G[status];
  const annual = usBracketTax(adjustedAnnual - tableStart, p.brackets[status]);
  return cents(annual / periods);
}

/** Flat withholding on supplemental wages (bonus, RSU vest), given the year's supplemental wages before them. */
export function usSupplementalWithholding(supplemental: number, priorSupplementalInYear: number, year: number): number {
  const p = usTaxYear(year);
  const room = Math.max(0, 1_000_000 - priorSupplementalInYear);
  const atFlat = Math.min(supplemental, room);
  return cents(atFlat * p.supplementalRate + (supplemental - atFlat) * p.supplementalRateAboveMillion);
}

/** Social Security withheld on a payment, given the employer's year-to-date FICA wages before it (to the cent). */
export function usSocialSecurityTax(wages: number, priorWagesInYear: number, year: number): number {
  const p = usTaxYear(year);
  const room = Math.max(0, p.socialSecurityWageBase - priorWagesInYear);
  return cents(Math.min(wages, room) * p.socialSecurityRate);
}

/** Medicare withheld on a payment (1,45 %, plus 0,9 % on the employer's wages above the threshold), to the cent. */
export function usMedicareTax(wages: number, priorWagesInYear: number, year: number): number {
  const p = usTaxYear(year);
  const above = Math.max(0, priorWagesInYear + wages - Math.max(p.additionalMedicareWithholdingThreshold, priorWagesInYear));
  return cents(wages * p.medicareRate + above * p.additionalMedicareRate);
}

/**
 * The Chile–US income tax convention's withholding rule on US dividends paid to a Chilean resident
 * (docs/us-1040-readings.md §2): Treasury's entry-into-force announcement applies the treaty's
 * withholding «for amounts paid or credited on or after February 1, 2024»; before that the statutory
 * 30 % of §871(a)(1) applied (no treaty), from then Art. 10(2)(b)'s 15 %.
 */
export const CHILE_US_TREATY_WITHHOLDING_FROM = "2024-02-01";
export const US_NRA_DIVIDEND_RATE_NO_TREATY = 0.3;
export const CHILE_US_TREATY_DIVIDEND_RATE = 0.15;

/** The US withholding rate on a US dividend paid to a Chilean resident on `payDay` (ISO). */
export function usDividendWithholdingRateForChileanResident(payDay: string): number {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(payDay)) throw new Error(`US withholding: pay day «${payDay}» is not YYYY-MM-DD`);
  return payDay >= CHILE_US_TREATY_WITHHOLDING_FROM ? CHILE_US_TREATY_DIVIDEND_RATE : US_NRA_DIVIDEND_RATE_NO_TREATY;
}
