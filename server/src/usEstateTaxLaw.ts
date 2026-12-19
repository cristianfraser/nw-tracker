/**
 * US estate tax for a decedent neither a US citizen nor domiciled in the US (a «nonresident not a
 * citizen», NRNC): the figures the estate-exposure meter (`usEstateExposure.ts`) reads. A leaf
 * module (no imports), the sibling of `usLegalParameters.ts`. Amounts are dollars, rates fractions.
 * None is indexed for inflation, so there is no table by year.
 *
 * Sources, read 2026-12-18 (docs/us-estate-tax-plan.md, E0):
 *
 * - The rate table: 26 U.S.C. §2001(c), law.cornell.edu/uscode/text/26/2001, read row by row
 *   («Not over $10,000 | 18 percent of such amount» … «Over $1,000,000 | $345,800, plus 40 percent
 *   of the excess of such amount over $1,000,000»). §2101(b) applies it to an NRNC's taxable estate.
 *   The One Big Beautiful Bill Act (P.L. 119-21) raised the basic exclusion of §2010(c) for citizens
 *   and residents only; §2001(c) and §2102(b) list no amendment from it.
 * - The credit: §2102(b)(1), «A credit of $13,000 shall be allowed against the tax imposed by
 *   section 2101» (law.cornell.edu/uscode/text/26/2102; $13,000 since Pub. L. 100-647, 1988; no
 *   indexing language). It equals the table's tax on $60,000, which is why that is the threshold.
 *   §2102(b)(3) reduces it by any gift-tax unified credit allowed before (gifts are not modelled).
 * - The filing threshold: Instructions for Form 706-NA (Rev. 09/2025, irs.gov/instructions/i706na)
 *   — file when the US-situs gross estate (plus the gift-tax specific exemption and adjusted taxable
 *   gifts) exceeds $60,000; the IRS page «Some nonresidents with U.S. assets must file estate tax
 *   returns» says the same.
 * - No treaty: the IRS list «Estate & gift tax treaties (international)» names Australia, Austria,
 *   Canada, Denmark, Finland, France, Germany, Greece, Ireland, Italy, Japan, the Netherlands, South
 *   Africa, Switzerland and the UK; Treasury's treaty table lists Chile only under the convention on
 *   taxes on income and capital. So a Chilean NRNC has the $13,000 credit and nothing else.
 * - Situs: §2104(a) (stock of a domestic corporation is US property), §2105(b)(1) (deposits whose
 *   interest is exempt under §871(i)(1) are not), §2105(b)(3) (portfolio-interest debt is not). A
 *   foreign corporation's stock is outside §2104(a). §2105(d), the look-through for a regulated
 *   investment company's shares, «shall not apply to estates of decedents dying after December 31,
 *   2011»: a US fund or ETF is US stock like any other.
 */

/** A row of §2001(c): over `over` (and up to the next row's), the tax is `base` plus `rate` of the excess. */
export type EstateTaxBracket = { over: number; base: number; rate: number };

/** §2001(c), as printed. */
export const US_ESTATE_TAX_BRACKETS: readonly EstateTaxBracket[] = [
  { over: 0, base: 0, rate: 0.18 },
  { over: 10_000, base: 1_800, rate: 0.2 },
  { over: 20_000, base: 3_800, rate: 0.22 },
  { over: 40_000, base: 8_200, rate: 0.24 },
  { over: 60_000, base: 13_000, rate: 0.26 },
  { over: 80_000, base: 18_200, rate: 0.28 },
  { over: 100_000, base: 23_800, rate: 0.3 },
  { over: 150_000, base: 38_800, rate: 0.32 },
  { over: 250_000, base: 70_800, rate: 0.34 },
  { over: 500_000, base: 155_800, rate: 0.37 },
  { over: 750_000, base: 248_300, rate: 0.39 },
  { over: 1_000_000, base: 345_800, rate: 0.4 },
];

/** §2102(b)(1): the unified credit of a nonresident not a citizen. */
export const US_ESTATE_NRA_UNIFIED_CREDIT = 13_000;

/** Form 706-NA: a return is due when the US-situs gross estate exceeds this. */
export const US_ESTATE_NRA_FILING_THRESHOLD = 60_000;

/** The tentative tax of §2001(c) on `amount` dollars (0 for nothing or less). */
export function usEstateTentativeTax(amount: number): number {
  if (!Number.isFinite(amount)) throw new Error(`usEstateTentativeTax: not a number: ${amount}`);
  if (amount <= 0) return 0;
  let row = US_ESTATE_TAX_BRACKETS[0]!;
  for (const b of US_ESTATE_TAX_BRACKETS) if (amount > b.over) row = b;
  return row.base + row.rate * (amount - row.over);
}

/**
 * The estimated tax on a US-situs estate of `amount` dollars: the tentative tax less the credit,
 * never below zero. No deductions (debts and expenses are allowed only in the proportion the US
 * estate bears to the worldwide one, §2106(a)(1)), no prior gifts.
 */
export function usEstateNraTax(amount: number): number {
  return Math.max(0, usEstateTentativeTax(amount) - US_ESTATE_NRA_UNIFIED_CREDIT);
}

/**
 * Depositary receipts and other lines with a US ISIN whose issuer is a foreign corporation: their
 * stock is outside §2104(a), so the ISIN's country does not decide. Keyed by ISIN, never a ticker.
 * Each entry names the issuer and where its ISIN was confirmed.
 */
export const FOREIGN_ISSUER_US_ISINS: ReadonlyMap<string, string> = new Map<string, string>([
  // CUSIP 874039100: Taiwan Semiconductor Manufacturing Co., Ltd. (Taiwan) ADS, NYSE «TSM» (Form 20-F cover page).
  ["US8740391003", "Taiwan Semiconductor Manufacturing Co., Ltd. ADS (Taiwan)"],
  // CUSIP 01609W102: Alibaba Group Holding Limited (Cayman Islands) ADS, NYSE «BABA» (Form 20-F cover page).
  ["US01609W1027", "Alibaba Group Holding Limited ADS (Cayman Islands)"],
  // CUSIP N07059210: ASML Holding N.V. (Netherlands) New York registry shares, Nasdaq «ASML» (Form 20-F cover page).
  ["USN070592100", "ASML Holding N.V. New York registry shares (Netherlands)"],
]);
