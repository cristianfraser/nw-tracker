/**
 * What the /tax-return page's year picker and Chile / US switch offer. No year is drafted for it:
 * a year whose draft fails must still leave the picker, so the other years and the US return stay
 * reachable.
 */
import type { TaxReturnYearsResponse } from "nw-tracker-contracts/dto/taxReturn";
import { chileWallClockNow } from "./chileDate.js";
import { availableF22TaxYears, filedTaxYears } from "./f22/payload.js";
import { F22_DEADLINE_MM_DD, openIncomeYear } from "./taxDefaultYear.js";
import { availableUsTaxYears } from "./us1040/draft.js";

/** The return being prepared (the año tributario declares the previous calendar year). */
export function defaultF22TaxYear(todayYmd: string = chileWallClockNow().ymd): number {
  const filed = filedTaxYears();
  return openIncomeYear(todayYmd, F22_DEADLINE_MM_DD, (income) => filed.includes(income + 1)) + 1;
}

/** The income year's US tax year when it has a 1040; null otherwise. */
export function usTaxYearOfIncomeYear(incomeYear: number, usYears: readonly number[] = availableUsTaxYears()): number | null {
  return usYears.includes(incomeYear) ? incomeYear : null;
}

export function buildTaxReturnYears(todayYmd: string = chileWallClockNow().ymd): TaxReturnYearsResponse {
  const usYears = availableUsTaxYears(todayYmd);
  return {
    default_tax_year: defaultF22TaxYear(todayYmd),
    years: availableF22TaxYears(todayYmd).map((taxYear) => ({ tax_year: taxYear, us_tax_year: usTaxYearOfIncomeYear(taxYear - 1, usYears) })),
  };
}
