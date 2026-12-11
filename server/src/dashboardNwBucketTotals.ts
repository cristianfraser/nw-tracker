import { periodAnchors } from "./periodAnchorDates.js";
import { liveDayAnchorYmd } from "./liveDayAnchor.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import {
  buildDashboardBucketValueTotalsAtLiveDayAnchors,
  buildDashboardBucketValueTotalsInUnit,
  type DashboardBucketValueTotals,
} from "./portfolioGroupValueAtDate.js";
import type { TsUnit } from "./rates.js";

export type DashboardNwBucketTotals = DashboardBucketValueTotals & {
  prior_closes: {
    month_end: string;
    year_end: string;
    day_end: string;
    month: DashboardBucketValueTotals;
    year: DashboardBucketValueTotals;
    day: DashboardBucketValueTotals;
  };
};

/**
 * The headline today and at the prior day / month / year closes in `unit`: one function for all
 * four (`buildDashboardBucketValueTotalsInUnit`), so each adds up to its net worth at the coin.
 */
export function buildDashboardNwBucketTotals(unit: TsUnit): DashboardNwBucketTotals {
  const asOfToday = chileCalendarTodayYmd();
  const { day: priorDayYmd, month: priorMonthEnd, year: priorYearEnd } = periodAnchors(asOfToday);
  return {
    ...buildDashboardBucketValueTotalsInUnit(asOfToday, unit),
    prior_closes: {
      month_end: priorMonthEnd,
      year_end: priorYearEnd,
      day_end: priorDayYmd,
      month: buildDashboardBucketValueTotalsInUnit(priorMonthEnd, unit),
      year: buildDashboardBucketValueTotalsInUnit(priorYearEnd, unit),
      // The live day's start: the same headline, every account at its own live day anchor.
      day: buildDashboardBucketValueTotalsAtLiveDayAnchors((id) => liveDayAnchorYmd(id), priorDayYmd, unit),
    },
  };
}
