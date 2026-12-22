import { useMemo } from "react";
import i18n from "./i18n";
import { buildGroupTabColorMaps, groupTabTotalStroke } from "./chartColors";

export type GroupTabColorMaps = {
  byDataKey: Map<string, string>;
  byAccountId: Map<number, string>;
};
import { rollupPerfPointsYearly, rollupTimeseriesBlockYearEnd } from "./dashboardTimeseriesYearly";
import { clipMonthsThenRollup, type TimeRange } from "./timeRange";
import type {
  AssetGroupSlug,
  GroupMonthlyPerformanceResponse,
  TimeseriesBlock,
} from "./types";
import { seriesColor } from "./chartTheme";

export type PortfolioGroupChartsColorSlug = AssetGroupSlug | "crypto" | "liabilities";

export function usePortfolioGroupCharts(opts: {
  displayValuationBlock: TimeseriesBlock | null;
  displayGroupPerf: GroupMonthlyPerformanceResponse | null;
  /** Per-surface periods: the valuation chart and the P/L combos roll up independently. */
  valuationIsYearly: boolean;
  /**
   * The P/L combos' Rango when they show years (their months are cut at it before the rollup:
   * a partial first year); null while they show months or days.
   */
  perfYearlyRange: TimeRange | null;
  chartColorSlug: PortfolioGroupChartsColorSlug;
  pieAllocationSlug: PortfolioGroupChartsColorSlug;
  colorPlanGroupSlug: "inversiones" | "brokerage" | "retirement";
  /** Nav node `color_rgb` for this group page (Total line / consolidated Δ). */
  groupColorRgb?: string | null;
  /** Nav `portfolio_groups.slug` (e.g. `brokerage_acciones`) for color fallback. */
  navGroupSlug?: string;
}) {
  const {
    displayValuationBlock,
    displayGroupPerf,
    valuationIsYearly,
    perfYearlyRange,
    chartColorSlug,
    pieAllocationSlug,
    colorPlanGroupSlug,
    groupColorRgb,
    navGroupSlug,
  } = opts;

  const valuationBlockForChart = useMemo(() => {
    if (!displayValuationBlock) return null;
    if (!valuationIsYearly) return displayValuationBlock;
    return rollupTimeseriesBlockYearEnd(displayValuationBlock);
  }, [displayValuationBlock, valuationIsYearly]);

  const groupPerfForChart = useMemo(() => {
    if (!displayGroupPerf?.points.length) return displayGroupPerf;
    if (perfYearlyRange == null) return displayGroupPerf;
    const barKeys = displayGroupPerf.bar_accounts.map((a) => a.bar_data_key);
    return {
      ...displayGroupPerf,
      points: clipMonthsThenRollup(displayGroupPerf.points, "year", perfYearlyRange, (months) =>
        rollupPerfPointsYearly(months, {
          sumKeys: barKeys,
          ytdKey: "ytd_group",
          accumKey: "accumulated_earnings",
          totalKey: "delta_total",
        })
      ),
    };
  }, [displayGroupPerf, perfYearlyRange]);

  const groupColorMaps: GroupTabColorMaps = useMemo(() => {
    const accLines = displayValuationBlock?.accounts;
    if (!accLines?.length) {
      return { byDataKey: new Map<string, string>(), byAccountId: new Map<number, string>() };
    }
    return buildGroupTabColorMaps(chartColorSlug, accLines, groupColorRgb);
  }, [chartColorSlug, displayValuationBlock, groupColorRgb]);

  const groupPerfBarSeries = useMemo(() => {
    if (!displayGroupPerf?.bar_accounts.length) return [];
    const lines = displayGroupPerf.bar_accounts.map((a) => ({
      account_id: a.account_id,
      name: a.name,
      dataKey: a.bar_data_key,
      color_rgb: a.color_rgb,
    }));
    const maps = buildGroupTabColorMaps(chartColorSlug, lines, groupColorRgb);
    return displayGroupPerf.bar_accounts.map((a) => ({
      dataKey: a.bar_data_key,
      name: `Δ ${a.name_i18n_key ? i18n.t(a.name_i18n_key, a.name_i18n_params) : a.name}`,
      color:
        groupColorMaps.byAccountId.get(a.account_id) ??
        maps.byDataKey.get(a.bar_data_key) ??
        seriesColor("cat-1", "#60a5fa"),
    }));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- i18n.language: bucket bar labels translate at render (no cached t()).
  }, [chartColorSlug, displayGroupPerf, groupColorMaps, groupColorRgb, i18n.language]);

  const groupTotalStroke = useMemo(
    () => groupTabTotalStroke(groupColorRgb, navGroupSlug ?? pieAllocationSlug),
    [groupColorRgb, navGroupSlug, pieAllocationSlug]
  );

  return {
    valuationBlockForChart,
    groupPerfForChart,
    groupColorMaps,
    groupPerfBarSeries,
    groupTotalStroke,
    colorPlanGroupSlug,
    chartColorSlug,
    pieAllocationSlug,
  };
}
