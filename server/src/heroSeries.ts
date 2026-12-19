import type { HeroSeriesPayload } from "nw-tracker-contracts/dto";
import { getDashboardOverviewDaily } from "./dashboardOverviewDaily.js";
import type { TsUnit } from "./rates.js";

export const HERO_SERIES_DEFAULT_DAYS = 30;
export const HERO_SERIES_MAX_DAYS = 365;

/**
 * The home hero's sparkline: the last `days` calendar days of the net-worth line of the cached
 * overview-daily payload (same builder, same live last point), nothing derived again. A day with no
 * net-worth value is left out (the overview draws it as a gap).
 */
export function buildHeroSeries(unit: TsUnit, days: number): HeroSeriesPayload {
  const overview = getDashboardOverviewDaily(unit, days);
  const points = overview.points.flatMap((p) => (p.net_worth == null ? [] : [{ as_of_date: p.as_of_date, value: p.net_worth }]));
  return { unit: overview.unit, days: overview.days, points };
}
