import { addCalendarMonths, monthEndUtcYmd, monthKeyFromYmd } from "nw-tracker-contracts";
import { chileCalendarAddDays, chileWallClockAt } from "./chileDate.js";

/**
 * Calendar arithmetic of the period anchors (day / month / year): pure dates, no account and no
 * value, so the deposit readers and the netting helpers can use it below the period marks.
 * The one place a «prior month-end», «prior year-end» or «calendar yesterday» is computed.
 */

/** Calendar month immediately before `monthKey` (`YYYY-MM`). Throws on anything else. */
export function priorCalendarMonthKey(monthKey: string): string {
  return addCalendarMonths(monthKey, -1);
}

/** Last day of the calendar month before `todayYmd`'s. */
export function priorMonthEndYmd(todayYmd: string): string {
  return monthEndUtcYmd(priorCalendarMonthKey(monthKeyFromYmd(todayYmd)));
}

/** December 31 of the year before `todayYmd`'s. */
export function priorYearEndYmd(todayYmd: string): string {
  const y = Number(todayYmd.slice(0, 4));
  if (!/^\d{4}-\d{2}-\d{2}$/.test(todayYmd) || !Number.isInteger(y)) {
    throw new Error(`priorYearEndYmd: expected YYYY-MM-DD, got ${JSON.stringify(todayYmd)}`);
  }
  return `${y - 1}-12-31`;
}

/** The calendar day before `todayYmd`: the Chile-day accounts' day anchor. */
export function priorCalendarDayYmd(todayYmd: string): string {
  return chileCalendarAddDays(todayYmd, -1);
}

/**
 * The day whose closes order nav rows, chart buckets and glance rows: yesterday on the Chile
 * clock, the stored values' last day. Never today's live values: an order read from live prices
 * made the sidebar and every page using it depend on every price (`X-Live-Inputs`), so each move
 * refetched them; the order holds for the day.
 */
export function orderingCloseYmd(now: Date = new Date()): string {
  return priorCalendarDayYmd(chileWallClockAt(now).ymd);
}

export type PeriodAnchorYmds = { day: string; month: string; year: string };

/** The day / month / year anchors of `todayYmd` (each the last day before its period). */
export function periodAnchors(todayYmd: string): PeriodAnchorYmds {
  return {
    day: priorCalendarDayYmd(todayYmd),
    month: priorMonthEndYmd(todayYmd),
    year: priorYearEndYmd(todayYmd),
  };
}
