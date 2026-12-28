import { useEffect, useMemo, useContext, type ComponentProps } from "react";
import { useStructuralValue } from "../useStructuralValue";
import { useLiveChartValue } from "../liveChartCadence";
import { useQueryClient } from "@tanstack/react-query";
import { createPortal } from "react-dom";
import { useLocation } from "react-router-dom";
import { isAboutPathname } from "../dashboardPath";
import { BlockProgress } from "../components/ui/BlockProgress";
import { LoadError } from "../components/ui/LoadError";
import {
  MonthlyPerformanceComboChart as LazyMonthlyPerformanceComboChart,
  ProportionalAreaChart as LazyProportionalAreaChart,
  LineChartPanel as LazyLineChartPanel,
} from "../components/charts/lazyCharts";
import { memoWithDisplayPreferences } from "../components/ui/memoWithDisplayPreferences";
import { NavAccountsTree } from "../components/nav/NavAccountsTree";
import { UpcomingPaymentsPanel } from "../components/dashboard/UpcomingPaymentsPanel";
import { GroupInfoBase } from "../components/group/GroupInfoBase";
import { LatestMovementsTable } from "../components/dashboard/LatestMovementsTable";
import { ExportToolbarButton } from "../components/export/ExportModal";
import {
  prefetchAccountsByPortfolioGroup,
  prefetchDashboardBundle,
} from "../queries/displayUnitQueries";
import { dashPickForNavStrip } from "../queries/fetchers";
import { bundleContent, dailyPayloadPending } from "../queries/pageShapeReady";
import {
  useAccountsByPortfolioGroup,
  useHeldDashboardBundle,
  useHeldDashboardOverviewDaily,
  useSidebarNav,
} from "../queries/hooks";
import { useDisplayPreferences } from "../context/DisplayPreferencesContext";
import { allocationBucketColor } from "../chartColors";
import { rollupPerfPointsYearly, rollupTimeseriesBlockYearEnd } from "../dashboardTimeseriesYearly";
import { useTranslation } from "../i18n";
import { buildGroupPageShellFromNav } from "../placeholders/groupPageShellFromNav";
import {
  buildPlaceholderDashboardBundle,
  buildPendingDashboardStripDash,
} from "../placeholders/dashboardPagePlaceholders";
import { enrichNavTreeWithAllAccounts, netWorthTreeWithLiabilitiesSubtree } from "../navAccountsTreeEnrich";
import { DASHBOARD_COLD_STRIP } from "../coldPageShape";
import { netWorthTableAccountsFromDash } from "../portfolioDashboardBuckets";
import { ReferenceLinesButton } from "../components/charts/ReferenceLinesButton";
import { clipMonthsThenRollup, timeRangeToDays } from "../timeRange";
import {
  LONG_RANGE_OPTIONS,
  monthYearSurfacePeriod,
  longSurfaceRange,
  useSurfaceAreaMode,
  useSurfaceCompositionView,
  useSurfacePercentMode,
  useSurfacePrefs,
} from "../surfaceDisplayPrefs";
import { ValueMapPanel as PlainValueMapPanel, valueMapView } from "../components/charts/ValueMapPanel";
import { SurfaceControls } from "../components/ui/SurfaceControls";
import { DashboardFlowsChart, DashboardFlowsPeriods } from "../components/dashboard/DashboardFlowsSummary";
import { PageGridTile } from "../components/layout/PageGridTile";
import {
  DashboardStripReadyContext,
  useDashboardAboutPreview,
  useDashboardChromeHeld,
  useDashboardFold,
} from "../dashboardFold";
import {
  dashboardAllocationStackSpans,
  dashboardTileOnFirstScreen,
  dashboardTileSmallSpan,
  dashboardTileWideSpan,
} from "../dashboardLayout";
import { useLayoutTier } from "../useIsNarrowViewport";
import { DashboardActivityFeed } from "../components/dashboard/DashboardActivity";
import { DashboardTopStrip } from "../components/dashboard/DashboardTopStrip";
import { DashboardClocks } from "../components/dashboard/DashboardClocks";
import { HeroSparkline, HeroSparklineFrame } from "../components/dashboard/HeroSparkline";
import type { TimeseriesBlock } from "../types";
import { PERIOD_AREA_FILL, PERIOD_AREA_STROKE, seriesColor, seriesTotalColor } from "../chartTheme";

const NET_WORTH_PORTFOLIO_GROUP = "net_worth";
/** The home detalle table: month and year rows only. */
const DASHBOARD_DETAIL_PERIODS = ["month", "year"] as const;

/** Overview line dataKeys the daily payload can feed. */
const DAILY_OVERVIEW_LINE_KEYS = new Set([
  "total_nw",
  "real_estate",
  "retirement",
  "brokerage",
  "cash",
  "invested",
  "liabilities",
]);

/** The daily point fields each overview line reads (USD milestone keys are the same on both). */
const DAILY_OVERVIEW_POINT_FIELD: Record<string, string> = {
  total_nw: "net_worth",
  cash: "cash_eqs",
};

type ComboRow = Record<string, string | number | null>;

/** The card strip's figures and the unit they are in. */
type StripCards = { dash: ReturnType<typeof dashPickForNavStrip>; unit: string };

/**
 * The P/L combo's yearly rows: class Δs and Σ Δ sum over the year's months in range,
 * YTD is that Σ Δ, the all-time level is sampled at year-end. `rollupChartPointsByYear` cannot
 * express the YTD: neither a flow nor a year-end level once the first year is cut at the Rango.
 */
const COMBINED_PERF_YEARLY = {
  sumKeys: [
    "delta_retirement",
    "delta_brokerage",
  ],
  ytdKey: "ytd_combined",
  accumKey: "accumulated_earnings",
  totalKey: "delta_combined",
};

/** The phone's «Latest movements»: a few rows and a link, so «Upcoming» shows soon after. */
const LATEST_MOVEMENTS_PHONE_ROWS = 5;

/** On the demo's About preview the net-worth lines draw in slowly the first time (a direct load does not). */
const NET_WORTH_ABOUT_ENTRANCE_MS = 3000;

// The dashboard page re-renders each time one of its queries answers (several times per price
// move); its chart tiles are memoized and re-render only when their own inputs change.
const LineChartPanel = memoWithDisplayPreferences(LazyLineChartPanel);
const MonthlyPerformanceComboChart = memoWithDisplayPreferences(LazyMonthlyPerformanceComboChart);
const ValueMapPanel = memoWithDisplayPreferences(PlainValueMapPanel);
const ProportionalAreaChart = memoWithDisplayPreferences(LazyProportionalAreaChart);
function allocationLineColor(line: { dataKey: string; color_rgb?: string | null }): string {
  return allocationBucketColor(line.dataKey, line.color_rgb);
}
type PerfComboProps = ComponentProps<typeof LazyMonthlyPerformanceComboChart>;
const OVERVIEW_COLOR_PLAN = { kind: "dashboard-overview" } as const;
const MONTH_YEAR_PERIOD_OPTIONS = ["month", "year"] as const;

export function DashboardPage() {
  const inAboutPreview = useDashboardAboutPreview();
  const chromeHeld = useDashboardChromeHeld();
  const fold = useDashboardFold();
  // The tiles below the fold fetch nothing of their own until they are shown (dashboardFold.ts).
  const belowFoldShown = fold === "full";
  // The tier's arrangement places the tiles (dashboardLayout.ts); the phone's net-worth chart is
  // below its fold.
  const tier = useLayoutTier();
  const netWorthChartShown = belowFoldShown || dashboardTileOnFirstScreen(tier, "net-worth-chart");
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const { displayUnit } = useDisplayPreferences();
  const overviewPrefs = useSurfacePrefs("home.overview", "day", "3y");
  const combosPrefs = useSurfacePrefs("home.combos", "month", "3y");
  const perfArea = useSurfaceAreaMode("home.perf");
  const perfPercent = useSurfacePercentMode("home.perf");
  const allocationPrefs = useSurfacePrefs("home.proportional", "month", "total");
  const compositionView = useSurfaceCompositionView("home.proportional");
  const { data: sidebarNav, isPending: navPending, isFetching: navFetching } = useSidebarNav(); // convention-ok: nav refetch gates «not found» only, no dim
  // «Load failed» only once the nav has answered without a net-worth tree; until then the page
  // renders its shell (static title, placeholder charts), dimmed.
  const navSettled = !navPending && !navFetching;
  const netWorthNav = sidebarNav?.net_worth ?? null;

  const navShell = useMemo(
    () => (netWorthNav ? buildGroupPageShellFromNav(netWorthNav) : null),
    [netWorthNav]
  );

  const { data: shapeAccounts } = useAccountsByPortfolioGroup(
    NET_WORTH_PORTFOLIO_GROUP,
    displayUnit,
    Boolean(netWorthNav)
  );
  // The bundle on screen: this unit's, or the one held while it loads (in ITS unit, dimmed).
  const bundle = useHeldDashboardBundle("home.bundle", displayUnit);
  const { error } = bundle;

  useEffect(() => {
    void prefetchAccountsByPortfolioGroup(queryClient, NET_WORTH_PORTFOLIO_GROUP, displayUnit);
    void prefetchDashboardBundle(queryClient, displayUnit);
  }, [queryClient, displayUnit]);

  const placeholderBundle = useMemo(
    () => buildPlaceholderDashboardBundle(displayUnit, undefined),
    [displayUnit]
  );

  const {
    content,
    loading: contentLoading,
  } = bundleContent(bundle, (d) => Boolean(d.dash && d.ts?.overview));

  // The zero placeholder only while there is no bundle to show at all (first visit).
  const resolved = content ?? placeholderBundle;
  const dash = resolved.dash;
  const ts = resolved.ts;
  const inversionesPerf = resolved.inversionesPerf;

  // No bundle yet: a zero strip from the sidebar nav, in its placeholder phase, its cards'
  // breakdown lines framed from the tree's accounts (drawn blank) so the cards keep their height.
  const placeholderStripDash = useMemo(
    () => (sidebarNav ? buildPendingDashboardStripDash(sidebarNav) : null),
    [sidebarNav]
  );
  // The strip's cards follow the bundle's own decision (`heldUnitPayload.ts`): the bundle on
  // screen — this unit's, or the one held across a switch or a remount, in ITS unit.
  const strip = useMemo(
    (): StripCards | undefined => (content ? { dash: content.dash, unit: content.dash.unit } : undefined),
    [content]
  );
  const stripCards = netWorthNav ? (strip ?? null) : null;
  // Nothing to show yet: a zero strip from the sidebar nav, in its placeholder phase.
  const stripDash = netWorthNav ? (stripCards?.dash ?? placeholderStripDash) : null;
  // The cards show real numbers (the bundle or a held bundle, never the zero
  // placeholder): the demo's About page shows its preview from then on (dashboardFold.ts).
  const stripReady = stripCards != null;
  const aboutBehind = isAboutPathname(useLocation().pathname);
  // The page dims as a whole only until the strip shows this unit's live figures (the bundle's);
  // after that each section dims on its own data, so «Flujos», «Últimos movimientos» and the
  // tables never wait on the bundle.
  const reportStripReady = useContext(DashboardStripReadyContext);
  useEffect(() => {
    if (stripReady) reportStripReady?.();
  }, [stripReady, reportStripReady]);

  const err = error instanceof Error ? error.message : error ? t("common.loadFailed") : null;
  // A failed load is shown too: the demo holds the page back until the strip is ready, which it
  // then never is.
  const loadFailed = err != null || (!netWorthNav && navSettled);
  useEffect(() => {
    if (loadFailed) reportStripReady?.();
  }, [loadFailed, reportStripReady]);

  const overviewIsDaily = overviewPrefs.period === "day";
  const overviewRange = longSurfaceRange(overviewPrefs.range, "3y");
  // Month and year only: a saved «day» (from when the chart offered it) reads as month.
  const combosPeriod = monthYearSurfacePeriod(combosPrefs.period);
  const combosRange = longSurfaceRange(combosPrefs.range, "3y");
  const combosIsYearly = combosPeriod === "year";
  const isYearly = combosIsYearly;

  // Day view: the net-worth chart swaps to the daily series (overview-daily fetch), held like
  // the bundle across a unit or range change (a held daily series is drawn, dimmed, in its unit).
  const overviewDays = timeRangeToDays(overviewRange);
  const overviewDaily = useHeldDashboardOverviewDaily(
    "home.overviewDaily",
    displayUnit,
    overviewDays,
    overviewIsDaily && netWorthChartShown
  );
  const overviewDailyData = overviewDaily.data;
  // The value map replaces the composition chart; only a real bundle (live or held) carries it.
  const valueMap = useMemo(
    () => valueMapView(content?.dash.value_map, content?.dash.value_map_color_bounds, "net_worth", dash.unit),
    [content, dash.unit]
  );
  // Net worth always has group children: the selected view is shown whatever is loading.
  const valueMapShown = compositionView.view === "map";
  const allocationIsDaily = allocationPrefs.period === "day";
  const allocationDays = timeRangeToDays(allocationPrefs.range);
  const allocationDailyEnabled = allocationIsDaily && !valueMapShown && belowFoldShown;
  const allocationDaily = useHeldDashboardOverviewDaily("home.allocationDaily", displayUnit, allocationDays, allocationDailyEnabled);
  const allocationDailyData = allocationDaily.data;
  // The bundle's own loading dims every chart.
  const overviewDailyPending = dailyPayloadPending(overviewIsDaily, overviewDaily);
  const allocationDailyPending = dailyPayloadPending(allocationIsDaily, allocationDaily);
  const valuationChartsLoading = contentLoading || (overviewIsDaily && overviewDaily.loading);
  const allocationLoading = contentLoading || (allocationIsDaily && allocationDaily.loading);
  const dailyOverviewBlock = useMemo(() => {
    if (!overviewIsDaily || overviewDailyPending) return null;
    // The lines (names, colours) are the bundle's: the placeholder's carry no colours, so
    // daily points drawn with them would show other colours until the bundle lands. Like the
    // monthly view, the pending frame stays until a real bundle (live or held) is on hand.
    if (!content) return null;
    if (!overviewDailyData?.points.length || !ts?.overview) return null;
    const lines = ts.overview.lines.filter(
      (l) => DAILY_OVERVIEW_LINE_KEYS.has(String(l.dataKey)) || l.level_currency != null
    );
    if (!lines.length) return null;
    const points = overviewDailyData.points.map((p) => {
      const src = p as unknown as Record<string, number | string | null>;
      const row: Record<string, string | number | null> = { as_of_date: p.as_of_date };
      for (const l of lines) {
        const key = String(l.dataKey);
        row[key] = src[DAILY_OVERVIEW_POINT_FIELD[key] ?? key] ?? null;
      }
      return row;
    });
    // The milestone anchors only while both payloads are in the same unit (a held bundle or a
    // held daily series of another unit would mix units).
    return {
      lines,
      points,
      card_debt_gaps: overviewDailyData.card_debt_gaps,
      ...(ts.unit === overviewDailyData.unit
        ? { referenceMilestoneByDate: ts.overview.referenceMilestoneByDate }
        : {}),
    };
  }, [overviewIsDaily, overviewDailyPending, content, overviewDailyData, ts?.overview, ts?.unit]);

  // The P/L + deposits combo arrives built (`inversionesPerf`: the inversiones consolidation's
  // months, deposits joined); the client only cuts it to the Rango and rolls years up.
  const inversionesPerfPoints = useMemo(
    (): ComboRow[] => (inversionesPerf?.points ?? []).map((p) => ({ ...p })),
    [inversionesPerf]
  );

  // The «%» view's yearly rows: the server compounds each year's return, so the client only
  // cuts them to the Rango (the chart does) and never rolls months up.
  const yearlyPctPoints = useMemo(
    (): ComboRow[] => (inversionesPerf?.yearly_pct ?? []).map((p) => ({ ...p })),
    [inversionesPerf]
  );

  const retirementBrokerageForCharts = useMemo(() => {
    if (!inversionesPerfPoints.length) return [];
    if (!isYearly) return inversionesPerfPoints;
    // Months cut at the combos' Rango first, then rolled up: a partial first year.
    return clipMonthsThenRollup(inversionesPerfPoints, "year", combosRange, (months) =>
      rollupPerfPointsYearly(months, COMBINED_PERF_YEARLY)
    );
  }, [inversionesPerfPoints, isYearly, combosRange]);

  const combosLoading = contentLoading;

  // Each valuation chart rolls up (or not) per its OWN period control.
  const overviewBlock = useMemo((): TimeseriesBlock | null => {
    if (!ts?.overview) return null;
    const base = {
      lines: ts.overview.lines,
      points: ts.overview.points,
      referenceMilestoneByDate: ts.overview.referenceMilestoneByDate,
      card_debt_gaps: ts.overview.card_debt_gaps,
    };
    if (overviewPrefs.period !== "year") return base;
    const { points, card_debt_gaps } = rollupTimeseriesBlockYearEnd(base);
    return { ...base, points, card_debt_gaps };
  }, [ts?.overview, overviewPrefs.period]);

  const bucketColorBySlug = useMemo(() => {
    const m = new Map<string, string>();
    for (const row of dash?.allocation ?? []) {
      m.set(row.group_slug, allocationBucketColor(row.group_slug, row.color_rgb));
    }
    return m;
  }, [dash?.allocation]);
  const retirementColor = bucketColorBySlug.get("retirement") ?? allocationBucketColor("retirement");
  const brokerageColor = bucketColorBySlug.get("brokerage") ?? allocationBucketColor("brokerage");

  const netWorthTableAccounts = useMemo(() => {
    const rows = content ? content.dash.accounts : (navShell?.dashAccounts ?? []);
    return netWorthTableAccountsFromDash(rows);
  }, [content, navShell?.dashAccounts]);

  const builtAccountsTreeRoot = useMemo(
    () =>
      netWorthNav && sidebarNav
        ? enrichNavTreeWithAllAccounts(
            netWorthTreeWithLiabilitiesSubtree(netWorthNav, sidebarNav.main),
            shapeAccounts ?? navShell?.accounts ?? []
          )
        : null,
    [netWorthNav, sidebarNav, shapeAccounts, navShell?.accounts]
  );
  // The accounts refetch on every price move; the tree reads only their names and places, so an
  // equal tree stays the same object and the memoized tree below does not render.
  const accountsTreeRoot = useStructuralValue(builtAccountsTreeRoot);

  // The P/L + deposits combo keeps its `home.combos` control (period + range).
  const combosXAxis = combosIsYearly ? ("year" as const) : ("month" as const);
  const combosControls = useMemo(
    () => (
      <SurfaceControls
        period={combosPeriod}
        onPeriodChange={combosPrefs.setPeriod}
        periodOptions={MONTH_YEAR_PERIOD_OPTIONS}
        range={combosRange}
        rangeOptions={LONG_RANGE_OPTIONS}
        onRangeChange={combosPrefs.setRange}
      />
    ),
    [combosPeriod, combosRange, combosPrefs.setPeriod, combosPrefs.setRange]
  );
  const { area: perfAreaMode, setArea: setPerfArea } = perfArea;
  const { percent: perfPct, setPercent: setPerfPct } = perfPercent;
  const perfControls = useMemo(
    () => (
      <span className="surface-controls">
        <label className="surface-controls__label">
          <input
            type="checkbox"
            checked={perfAreaMode === "total"}
            onChange={(e) => setPerfArea(e.target.checked ? "total" : "ytd")}
          />
          <span data-focus-label="">{t("dashboard.sections.areaTotalToggle")}</span>
        </label>
        <label className="surface-controls__label">
          <input
            type="checkbox"
            checked={perfPct}
            onChange={(e) => setPerfPct(e.target.checked)}
          />
          <span data-focus-label="">{t("dashboard.sections.percentToggle")}</span>
        </label>
        {combosControls}
      </span>
    ),
    [perfAreaMode, setPerfArea, perfPct, setPerfPct, combosControls, t]
  );

  // The «%» view: the same granularity, the server's return fields in place of the money ones.
  const perfPctView = perfPercent.percent;
  const perfChartPoints: ComboRow[] = perfPctView
    ? isYearly
      ? yearlyPctPoints
      : retirementBrokerageForCharts
    : retirementBrokerageForCharts;
  const pctRetirementName = isYearly
    ? t("dashboard.percentMode.retirementYearly")
    : t("dashboard.percentMode.retirementMonthly");
  const pctBrokerageName = isYearly
    ? t("dashboard.percentMode.brokerageYearly")
    : t("dashboard.percentMode.brokerageMonthly");
  const pctCombinedName = isYearly
    ? t("dashboard.percentMode.combinedYearly")
    : t("dashboard.percentMode.combinedMonthly");

  // The combo's series, kept across renders: the chart is memoized and compares them by identity.
  const perfBarSeries = useMemo(
    (): PerfComboProps["barSeries"] =>
      perfPctView ? [
        // Each class's own return, side by side (no stack).
        { dataKey: "pct_retirement", name: pctRetirementName, color: retirementColor },
        { dataKey: "pct_brokerage", name: pctBrokerageName, color: brokerageColor },
      ] : [
        {
          dataKey: "delta_retirement",
          name: isYearly
            ? t("dashboard.sections.deltaRetirementYearly")
            : t("dashboard.sections.deltaRetirementMonthly"),
          color: retirementColor,
          stackId: "pl",
        },
        {
          dataKey: "delta_brokerage",
          name: isYearly
            ? t("dashboard.sections.deltaBrokerageYearly")
            : t("dashboard.sections.deltaBrokerageMonthly"),
          color: brokerageColor,
          stackId: "pl",
        },
      ],
    [perfPctView, isYearly, pctRetirementName, pctBrokerageName, retirementColor, brokerageColor, t]
  );
  const perfLineSeries = useMemo(
    (): PerfComboProps["lineSeries"] =>
      perfPctView ? [
        ...(perfArea.area === "total"
          ? [
              {
                dataKey: "accumulated_pct",
                name: t("dashboard.percentMode.accumulated"),
                stroke: seriesTotalColor("#e2e8f0"),
                strokeWidth: 2,
                strokeDasharray: "",
              },
            ]
          : []),
        { dataKey: "pct_combined", name: pctCombinedName, stroke: seriesColor("pl", "#38bdf8") },
      ] : [
        ...(perfArea.area === "total"
          ? [
              {
                dataKey: "accumulated_earnings",
                name: t("dashboard.sections.accumulatedEarnings"),
                stroke: seriesTotalColor("#e2e8f0"),
                strokeWidth: 2,
                strokeDasharray: "",
              },
            ]
          : []),
        {
          dataKey: "delta_combined",
          name: isYearly ? t("dashboard.combinedAnnualDelta") : t("dashboard.combinedMonthlyDelta"),
          stroke: seriesColor("pl", "#38bdf8"),
        },
      ],
    [perfPctView, isYearly, perfArea.area, pctCombinedName, t]
  );
  // The net-worth chart's block and controls, kept across renders for the same reason. Until a
  // real bundle is on hand (live or held), every period shows the pending frame (title, controls,
  // legend), never the placeholder's zero lines: those only flashed before the draw-in.
  const netWorthChartBlock = useMemo((): TimeseriesBlock | null => {
    if (!overviewBlock) return null;
    if (overviewIsDaily) return dailyOverviewBlock ?? { lines: overviewBlock.lines, points: [] };
    return content ? overviewBlock : { lines: overviewBlock.lines, points: [] };
  }, [overviewBlock, overviewIsDaily, dailyOverviewBlock, content]);
  // What the net-worth chart reads together, on the charts' slow clock under live prices
  // (`liveChartCadence.ts`): a new all-time high must not move its marker off a held line.
  const netWorthAth = overviewIsDaily
    ? dailyOverviewBlock
      ? (overviewDailyData?.ath ?? null)
      : null
    : overviewPrefs.period === "year"
      ? (ts?.overview?.ath?.year ?? null)
      : (ts?.overview?.ath?.month ?? null);
  const netWorthUnit = overviewIsDaily ? (overviewDailyData?.unit ?? ts?.unit) : ts?.unit;
  const netWorthChartLive = useMemo(
    () => ({ block: netWorthChartBlock, unit: netWorthUnit, ath: netWorthAth }),
    [netWorthChartBlock, netWorthUnit, netWorthAth]
  );
  const netWorthChart = useLiveChartValue(
    netWorthChartLive,
    `${overviewPrefs.period}|${overviewRange}|${netWorthUnit}|${netWorthChartBlock?.points.length ? "points" : "empty"}`,
    !valuationChartsLoading
  );
  const perfChartUnit = inversionesPerf?.unit ?? ts?.unit;
  const perfChartLive = useMemo(() => ({ points: perfChartPoints, unit: perfChartUnit }), [perfChartPoints, perfChartUnit]);
  const perfChart = useLiveChartValue(
    perfChartLive,
    `${perfPctView}|${isYearly}|${combosRange}|${perfChartUnit}|${perfChartPoints.length ? "points" : "empty"}`,
    !combosLoading
  );
  const valueMapChart = useLiveChartValue(valueMap, `${valueMap.unit}|${valueMap.root ? "root" : (valueMap.empty ?? "none")}`, !contentLoading);
  const allocationBlockNow = allocationIsDaily
    ? allocationDailyPending
      ? null
      : (allocationDailyData?.allocation_proportional ?? null)
    : (ts?.allocation_proportional ?? null);
  // On the charts' slow clock under live prices (`liveChartCadence.ts`).
  const allocationBlock = useLiveChartValue(
    allocationBlockNow,
    `${allocationPrefs.period}|${allocationPrefs.range}|${allocationBlockNow ? "block" : "empty"}`,
    !allocationLoading
  );

  const allocationControls = useMemo(
    () => (
      <SurfaceControls
        view={compositionView.view}
        onViewChange={compositionView.setView}
        period={allocationPrefs.period}
        onPeriodChange={allocationPrefs.setPeriod}
        range={allocationPrefs.range}
        onRangeChange={allocationPrefs.setRange}
      />
    ),
    [
      compositionView.view,
      compositionView.setView,
      allocationPrefs.period,
      allocationPrefs.setPeriod,
      allocationPrefs.range,
      allocationPrefs.setRange,
    ]
  );
  const overviewControls = useMemo(
    () => (
      <SurfaceControls
        period={overviewPrefs.period}
        onPeriodChange={overviewPrefs.setPeriod}
        range={overviewRange}
        onRangeChange={overviewPrefs.setRange}
        rangeOptions={LONG_RANGE_OPTIONS}
        trailing={<ReferenceLinesButton />}
      />
    ),
    [overviewPrefs.period, overviewPrefs.setPeriod, overviewPrefs.setRange, overviewRange]
  );

  // The strip's dashboard-only slots, kept across renders (the strip is memoized): the hero's
  // sparkline on the phone, the clocks right of the summary cards on desktop. Neither in the
  // demo's About preview; both from the start of its move in, so it lands where it stays.
  const heroSparkShown = tier === "m" && !chromeHeld;
  const heroSlot = useMemo(() => (heroSparkShown ? <HeroSparkline /> : undefined), [heroSparkShown]);
  const heroFrame = useMemo(() => (heroSparkShown ? <HeroSparklineFrame /> : undefined), [heroSparkShown]);
  const clocksAsideShown = tier !== "m" && !chromeHeld;
  const summaryAside = useMemo(() => (clocksAsideShown ? <DashboardClocks variant="row" /> : undefined), [clocksAsideShown]);
  // One element across the page's renders, like the aside: the clock line and the activity banner
  // re-render on their own minute tick and queries, not on every dashboard render.
  const topStripShown = tier === "m" && !chromeHeld;
  const topStrip = useMemo(() => (topStripShown ? <DashboardTopStrip /> : undefined), [topStripShown]);

  if (err) {
    return (
      <main>
        <LoadError error={error} quiet={aboutBehind} />
      </main>
    );
  }

  // The blocks are always on hand (placeholder, held or real bundle); the nav only counts once
  // it has answered.
  if ((!netWorthNav && navSettled) || !overviewBlock || !netWorthChartBlock) {
    return (
      <main>
        <LoadError error={null} line={t("common.loadFailed")} muted quiet={aboutBehind} />
      </main>
    );
  }

  // Composition chart: shares served with the bundle (monthly) or from
  // the overview-daily payload (none while it is pending: the pending frame); overview line
  // dataKey `cash` maps to the cash_eqs bucket color.
  const netWorthChartTile = (
    <PageGridTile
      id="net-worth-chart"
      className="chart-grid chart-grid--full-width-stack"
    >
      <LineChartPanel
        title={t("dashboard.sections.overviewTitle")}
        block={netWorthChart.block ?? netWorthChartBlock}
        displayUnit={netWorthChart.unit ?? ts.unit}
        thickKey="total_nw"
        includeAccumulatedLines={false}
        colorPlan={OVERVIEW_COLOR_PLAN}
        entranceMs={inAboutPreview ? NET_WORTH_ABOUT_ENTRANCE_MS : undefined}
        xAxisGranularity={
          overviewIsDaily ? "day" : overviewPrefs.period === "year" ? "year" : "month"
        }
        timeRange={overviewRange}
        athMarker={netWorthChart.ath}
        controls={overviewControls}
        loading={valuationChartsLoading}
      />
    </PageGridTile>
  );

  // Below the cards, the main chart and the rail: two equal columns on the big desktop.
  const flowsChartTile = (
    <DashboardFlowsChart displayUnit={displayUnit} alone={retirementBrokerageForCharts.length === 0} />
  );
  const perfComboTile =
    retirementBrokerageForCharts.length > 0 ? (
      <PageGridTile
        id="perf-combo"
        wideSpan={dashboardTileWideSpan("perf-combo")}
        smallSpan={dashboardTileSmallSpan("perf-combo")}
        className="chart-grid chart-grid--full-line"
      >
        <MonthlyPerformanceComboChart
          title={
            isYearly ? t("dashboard.sections.perfChartTitleYearly") : t("dashboard.sections.perfChartTitleMonthly")
          }
          points={perfChart.points}
          displayUnit={perfChart.unit ?? ts.unit}
          valueFormat={perfPctView ? "percent" : "money"}
          xAxisGranularity={combosXAxis}
          timeRange={combosRange}
          controls={perfControls}
          barSeries={perfBarSeries}
          // The YTD area always shows; the «Total» toggle adds the all-time P/L as a line.
          areaKey={perfPctView ? "ytd_pct" : "ytd_combined"}
          areaName={
            isYearly ? t("dashboard.sections.yearTotalCombined") : t("dashboard.sections.ytdCombined")
          }
          areaFill={PERIOD_AREA_FILL}
          areaStroke={PERIOD_AREA_STROKE}
          alternateYearAreaStripes
          lineSeries={perfLineSeries}
          loading={combosLoading}
        />
      </PageGridTile>
    ) : null;

  // From 880 one column with Rentabilidad under it, beside the detalle table (GroupInfoBase).
  const dashboardAllocation = (
    <PageGridTile id="allocation" className="chart-grid chart-grid--full-line">
      {valueMapShown ? (
        <ValueMapPanel
          title={t("dashboard.allocation.title")}
          surfaceId="home.map"
          view={compositionView.view}
          onViewChange={compositionView.setView}
          root={valueMapChart.root}
          bounds={valueMapChart.bounds}
          empty={valueMapChart.empty}
          unit={valueMapChart.unit}
          loading={contentLoading}
        />
      ) : (
        <ProportionalAreaChart
          title={t("dashboard.allocation.title")}
          block={allocationBlock}
          xAxisGranularity={
            allocationIsDaily && allocationBlock
              ? "day"
              : allocationPrefs.period === "year"
                ? "year"
                : "month"
          }
          timeRange={allocationPrefs.range}
          controls={allocationControls}
          colorFor={allocationLineColor}
          loading={allocationLoading}
        />
      )}
    </PageGridTile>
  );

  // The demo holds the page back, drawn but unseen, until the strip is ready: the wait is said
  // over it.
  const heldBack = reportStripReady != null && !stripReady && !aboutBehind;

  return (
    <>
    {heldBack ? createPortal(<BlockProgress variant="window" />, document.body) : null}
    <GroupInfoBase
      loading={contentLoading}
      mainFigureLoading={contentLoading}
      portfolio={
        netWorthNav && stripDash
          ? {
              navNode: netWorthNav,
              groupSlug: "net_worth",
              dash: stripDash,
              unit: stripCards?.unit ?? displayUnit,
            }
          : null
      }
      coldStripShape={DASHBOARD_COLD_STRIP}
      charts={null}
      tableAccounts={netWorthTableAccounts}
      dashboard={{
        mainClassName: "page-dashboard",
        serverPaginatedMonthlyDetail: true,
        detailPeriods: DASHBOARD_DETAIL_PERIODS,
        flowsTitleKey: "dashboard.wealthFlowsTitle",
        flowsExcludeSpending: true,
        tier,
        tiles: {
          "net-worth-chart": netWorthChartTile,
          "flows-periods": <DashboardFlowsPeriods displayUnit={displayUnit} />,
          "cc-upcoming": (
            <UpcomingPaymentsPanel
              data={bundle.data?.upcomingPayments ?? null}
              loading={contentLoading}
              error={bundle.error}
            />
          ),
          "latest-movements": (
            <LatestMovementsTable
              data={bundle.data?.latestMovements ?? null}
              unit={bundle.unit ?? null}
              loading={contentLoading}
              error={bundle.error}
              maxRows={tier === "m" ? LATEST_MOVEMENTS_PHONE_ROWS : undefined}
            />
          ),
          "flows-chart": flowsChartTile,
          "perf-combo": perfComboTile,
          allocation: dashboardAllocation,
        },
        // Activity: a feed beside the flow periods on every desktop (under them where their pair is
        // too narrow), a banner atop the phone's page; neither in the demo's About preview, whose
        // height is measured once.
        flowsFeed: tier !== "m" && !chromeHeld ? <DashboardActivityFeed /> : undefined,
        topStrip,
        heroSlot,
        heroFrame,
        summaryAside,
        allocationStackSpans: dashboardAllocationStackSpans(),
        tileWideSpan: dashboardTileWideSpan,
        tileSmallSpan: dashboardTileSmallSpan,
        fold,
      }}
      accountsTree={
        accountsTreeRoot ? (
          <NavAccountsTree
            root={accountsTreeRoot}
            titleI18nKey="dashboard.accountsTreeTitle"
            emptyI18nKey="dashboard.accountsTreeEmpty"
          />
        ) : null
      }
      exportSlot={<ExportToolbarButton exportPath="/api/groups/net_worth/export.xlsx" />}
    />
    </>
  );
}
