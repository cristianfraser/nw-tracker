/**
 * The year a tax page opens on: the return being prepared. Last calendar year's income is that
 * return until it is filed or its filing deadline has passed; from then on it is this year's
 * income, whose return is filed next year.
 *
 * Chile: on 2026-12-19 the page opens on AT2027 (2026 income); it stays there through April 2027,
 * and from AT2027's filing (or 1 May 2027) it opens on AT2028. The US 1040 follows the same rule
 * on its own deadline.
 */
export function openIncomeYear(todayYmd: string, deadlineMmDd: string, isFiled: (incomeYear: number) => boolean): number {
  const year = Number(todayYmd.slice(0, 4));
  const lastYear = year - 1;
  const lastYearOpen = !isFiled(lastYear) && todayYmd.slice(5) <= deadlineMmDd;
  return lastYearOpen ? lastYear : year;
}

/** The F22 is filed in April of the año tributario (SII's period closes on 30 April). */
export const F22_DEADLINE_MM_DD = "04-30";

/** Form 1040 is due on 15 April of the year after the income. */
export const F1040_DEADLINE_MM_DD = "04-15";
