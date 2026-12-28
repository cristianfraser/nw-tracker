import {
  type ProportionalSeriesBlock,
} from "./proportionalSeries.js";
import {
  buildCompositionBlock,
  compositionLineSpecsFromNavTree,
  compositionValuesOnGridClp,
} from "./dashboardComposition.js";
import { cacheKeyDailyOverview } from "./cacheFamilies.js";
import { getAggregationCached } from "./cacheRegistry.js";
import type { StatementGapSpanDto } from "nw-tracker-contracts/dto/creditCard";
import { cardDebtGapsField, cardsCountedInGroup } from "./cards/cardDebtGaps.js";
import { nodeMembersSum, nodeValueSeriesOnGrid } from "./nodeValue.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import {
  chileCalendarDaysListEndingAt,
  DAILY_SERIES_MAX_DAYS,
  totalRangeDays,
} from "./dailySeries.js";
import { getNetWorthAllTimeHigh, type NetWorthAthDto } from "./netWorthAllTimeHigh.js";
import { investmentRootSlugs } from "./navTreeModel.js";
import {
  buildDashboardBucketDailySeriesClp,
  buildDashboardBucketDailySeriesInUnit,
  dashboardBucketsTodayInUnit,
} from "./portfolioGroupValueAtDate.js";
import type { TsUnit } from "./rates.js";
import { isHomeCurrency } from "./displayUnits.js";
import {
  listAccountsForGroupTab,
  milestoneFieldsForDate,
} from "./valuationTimeseries.js";

/**
 * Daily net-worth overview: one point per **calendar day** ending at Chile today (same grid
 * as `dailySeries.ts` — weekends/holidays included, each account flat on its own closed
 * days), each valued by summing per-account marks per bucket
 * (`buildDashboardBucketDailySeriesClp` — the consolidated monthly closing would flatten
 * every day of a month to one value). The last point uses the live mark stack, matching
 * the headline the same way the Rentabilidad strip's live leg does. Served by
 * `GET /api/dashboard/overview-daily`; cached under `daily.overview|…` and dropped with the
 * daily-series namespace.
 */

export type OverviewDailyPoint = {
  as_of_date: string;
  net_worth: number | null;
  real_estate: number | null;
  retirement: number | null;
  brokerage: number | null;
  cash_eqs: number | null;
  /** Retirement + brokerage level (the monthly overview's dashed reference line). */
  invested: number | null;
  /** Pasivos: Σ liability-account marks (mortgage balance + CC owed-on-date). */
  liabilities: number | null;
} & {
  /** USD milestone reference levels (`usd_50k`, …): the US$ amount in the request unit on that
   * day (flat in USD), same keys as the monthly overview's reference lines. */
  [usdMilestoneKey: `usd_${string}`]: number | null;
  [customReferenceKey: `custom_ref_${string}`]: number | null;
};

export type OverviewDailyPayload = {
  unit: TsUnit;
  days: number;
  end_ymd: string;
  points: OverviewDailyPoint[];
  /** Composition shares for the home pie-replacement chart (same dataKeys as the monthly block). */
  allocation_proportional: ProportionalSeriesBlock;
  /** All-time high of the net-worth line in the request unit (full-history daily walk, see `netWorthAllTimeHigh.ts`). */
  ath: NetWorthAthDto | null;
  /** The days net worth lacks a card's debt (`cards/cardDebtGaps.ts`). */
  card_debt_gaps?: StatementGapSpanDto[];
};

/**
 * Σ liability-account values per grid day in `unit` (same accounts as the Pasivos group daily
 * view); null on a day no liability account has a value.
 */
function liabilitiesByDate(grid: readonly string[], unit: TsUnit): Map<string, number | null> {
  const rows = listAccountsForGroupTab("liabilities");
  // Pasivos nets nothing; exact like every chart level.
  const values = nodeValueSeriesOnGrid(rows, grid, unit, { netsLinkedCards: false });
  const out = new Map<string, number | null>();
  grid.forEach((ymd, gi) => out.set(ymd, values[gi] ?? null));
  return out;
}

function buildOverviewDaily(unit: TsUnit, days: number): OverviewDailyPayload {
  const endYmd = chileCalendarTodayYmd();
  const count = days === 0 ? totalRangeDays(endYmd) : days;
  const grid = chileCalendarDaysListEndingAt(endYmd, count);
  const byDate = buildDashboardBucketDailySeriesClp(grid);
  const liabByDate = liabilitiesByDate(grid, "clp");
  // In another unit: Σ of each account's own value in it per day (never the bucket's pesos ÷ one rate).
  const byDateUnit = isHomeCurrency(unit) ? byDate : buildDashboardBucketDailySeriesInUnit(grid, unit);
  const liabByDateUnit = isHomeCurrency(unit) ? liabByDate : liabilitiesByDate(grid, unit);

  // Same leading-null convention as the monthly overview: real_estate and liabilities stay
  // null (line not drawn) until their first non-zero value — a flat 0 pre-ownership reads
  // as data, not absence. Any bucket is null (a gap) on a day none of its accounts has a value.
  let reStarted = false;
  let liabStarted = false;
  // Today in another unit is the headline's figure (Σ of each account's own value in it), never
  // the bucket's pesos ÷ one live rate: a cuota or a pre-open stock is priced on an earlier day.
  const unitToday = isHomeCurrency(unit) ? null : dashboardBucketsTodayInUnit(unit);
  const points: OverviewDailyPoint[] = grid.map((ymd) => {
    const row = byDate.get(ymd)!;
    const isToday = ymd === endYmd && unitToday != null;
    const rowUnit = byDateUnit.get(ymd)!;
    const bucket = (slug: string): number | null => {
      const v = isToday ? unitToday![slug] : rowUnit[slug];
      if (v === undefined) throw new Error(`overview-daily: ${slug} is not a net-worth bucket`);
      return v;
    };
    const reClp = row.real_estate;
    if (reClp === undefined) throw new Error("overview-daily: no real_estate bucket");
    if (!reStarted && reClp != null && Math.abs(reClp) >= 0.5) reStarted = true;
    const liabClp = liabByDate.get(ymd);
    if (liabClp === undefined) throw new Error(`overview-daily: no liabilities for ${ymd}`);
    if (!liabStarted && liabClp != null && Math.abs(liabClp) >= 0.5) liabStarted = true;
    return {
      as_of_date: ymd,
      net_worth: bucket("net_worth"),
      real_estate: reStarted ? bucket("real_estate") : null,
      retirement: bucket("retirement"),
      brokerage: bucket("brokerage"),
      cash_eqs: bucket("cash_eqs"),
      invested: nodeMembersSum(investmentRootSlugs().map(bucket)),
      liabilities: liabStarted ? (liabByDateUnit.get(ymd) ?? null) : null,
      ...milestoneFieldsForDate(ymd, unit),
    };
  });

  // Composition shares (day grain): the same lines and marks as the monthly block, sampled
  // daily (shares are unit-invariant, so the CLP marks serve both units).
  const compositionSpecs = compositionLineSpecsFromNavTree((slug) => listAccountsForGroupTab(slug));
  const allocation_proportional = buildCompositionBlock(
    grid,
    compositionSpecs,
    compositionValuesOnGridClp(compositionSpecs, grid)
  );

  return {
    unit,
    days,
    end_ymd: endYmd,
    points,
    allocation_proportional,
    ath: getNetWorthAllTimeHigh(unit),
    ...cardDebtGapsField(cardsCountedInGroup("net_worth", listAccountsForGroupTab("liabilities").map((r) => r.account_id))),
  };
}

export const OVERVIEW_DAILY_DEFAULT_DAYS = 90;

/** The home net-worth chart's default daily view (Diario, Rango 3y): what the warmer builds and the cache canary reads. */
export const HOME_OVERVIEW_DAILY_DAYS = 1096;

/** Validated + aggregation-cached overview series. Throws on an out-of-bounds window. */
export function getDashboardOverviewDaily(
  unit: TsUnit,
  days: number
): OverviewDailyPayload {
  if (!Number.isInteger(days) || days < 0 || days > DAILY_SERIES_MAX_DAYS) {
    throw new Error(`overview-daily: days must be 0..${DAILY_SERIES_MAX_DAYS}, got ${days}`);
  }
  return getAggregationCached(cacheKeyDailyOverview(unit, days), () =>
    buildOverviewDaily(unit, days)
  );
}
