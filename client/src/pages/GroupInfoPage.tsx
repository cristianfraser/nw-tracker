import { useCallback, useMemo, useState } from "react";
import { useLocation } from "react-router-dom";
import { ExportToolbarButton } from "../components/export/ExportModal";
import {
  EMPTY_VALUATION_BLOCK,
  GroupPlCombo as PlainGroupPlCombo,
  GroupValuationChart as PlainGroupValuationChart,
} from "../components/charts/GroupCharts";
import { groupPerfAbsent } from "../components/charts/groupPerfAbsent";
import { useDisplayPreferences } from "../context/DisplayPreferencesContext";
import {
  buildDisplayGroupPerf,
  buildDisplayProportional,
  buildDisplayValuationBlock,
  resolveGroupPageChartContext,
} from "../groupPageChartViews";
import type { AssetGroupSlug } from "../types";
import {
  findBestNavNodeForPathname,
  resolveGroupPageApiParams,
  resolveLinkedCardNavChildren,
} from "../portfolioNavFromApi";
import { resolveNavTreeLabel } from "../sidebarNavFromApi";
import { usePortfolioGroupCharts, type GroupTabColorMaps } from "../usePortfolioGroupCharts";
import { useTranslation } from "../i18n";
import { dailyPayloadPending } from "../queries/pageShapeReady";
import { useHeldDailySeries, useSidebarNav } from "../queries/hooks";
import { buildDailyValuationBlock } from "../dailySeriesChart";
import { servedDailyPerfComboPoints } from "../servedDailyPerfCombo";
import { timeRangeToDays } from "../timeRange";
import { useSurfacePrefs } from "../surfaceDisplayPrefs";
import { ValueMapPanel as PlainValueMapPanel, valueMapView } from "../components/charts/ValueMapPanel";
import { SurfaceControls } from "../components/ui/SurfaceControls";
import { useMarkUsagePageNotFound } from "../usagePageTiming";
import { usePortfolioPageData } from "./usePortfolioPageData";
import { BasketGroupPage } from "./BasketGroupPage";
import { InvestmentGroupPage } from "./InvestmentGroupPage";
import {
  ProportionalAreaChart as LazyProportionalAreaChart,
  StackedValueAreaChart as LazyStackedValueAreaChart,
} from "../components/charts/lazyCharts";
import { memoWithDisplayPreferences } from "../components/ui/memoWithDisplayPreferences";
import { useLiveChartValue } from "../liveChartCadence";
import { useStructuralValue } from "../useStructuralValue";
import { chartStrokeFromRgbTriplet, groupTabPieSliceFill } from "../chartColors";
import { GROUP_TAB_VAL_TOTAL } from "../groupTabAggregation";
import { rollupTimeseriesBlockYearEnd } from "../dashboardTimeseriesYearly";
import { useSurfacePercentMode } from "../surfaceDisplayPrefs";
import type {
  GroupGlanceRowDto,
  NavTreeNodeDto,
  ProportionalSeriesLineDto,
  TimeseriesAccountLine,
  TimeseriesBlock,
} from "../types";
import type { GlancePendingNode } from "../components/group/GroupGlance";
import { PageTitleRow } from "../components/layout/PageTitleRow";
import { Tooltip } from "../components/ui/Tooltip";
import { LoadError } from "../components/ui/LoadError";

// The charts redraw only when what they draw changes: a live price move reaches them once per
// tick of the charts' clock (`liveChartCadence.ts`), so every prop they get keeps its identity
// between moves (held chart values, memoized controls, colour functions over stable maps).
const GroupValuationChart = memoWithDisplayPreferences(PlainGroupValuationChart);
const GroupPlCombo = memoWithDisplayPreferences(PlainGroupPlCombo);
const ValueMapPanel = memoWithDisplayPreferences(PlainValueMapPanel);
const ProportionalAreaChart = memoWithDisplayPreferences(LazyProportionalAreaChart);
const StackedValueAreaChart = memoWithDisplayPreferences(LazyStackedValueAreaChart);
const NO_PERF_POINTS: Record<string, string | number | null>[] = [];

/** `maps` with its identity kept while its colours are the same (a rebuild on each payload). */
function useStableColorMaps(maps: GroupTabColorMaps): GroupTabColorMaps {
  const key = JSON.stringify([[...maps.byDataKey], [...maps.byAccountId]]);
  const [held, setHeld] = useState({ key, maps });
  if (held.key !== key) {
    setHeld({ key, maps });
    return maps;
  }
  return held.maps;
}

/**
 * A net-worth group's page (`/inversiones/*`, `/cash_eqs/*`): the basket page for a group declared
 * a basket, else the glance page ({@link InvestmentGroupPage}) — for a group at or under
 * «Inversiones» and, in its cash form, for a group of the cash bucket. The server marks the node
 * (`basket`, `investment_glance`, `cash_glance`); this page builds the charts they share.
 */
export function GroupInfoPage() {
  const { t } = useTranslation();
  const { pathname } = useLocation();

  const { displayUnit } = useDisplayPreferences();
  const { data: sidebarNav, isPending: navPending, isFetching: navFetching } = useSidebarNav(); // convention-ok: nav refetch gates «not found» only, no dim
  // «Not found» only once the nav has answered without this route; until then the page renders
  // its shell (empty title, placeholder charts), dimmed.
  const navSettled = !navPending && !navFetching;

  const navMatchNode = useMemo(
    () => findBestNavNodeForPathname(sidebarNav?.main, pathname),
    [sidebarNav, pathname]
  );

  const apiParams = navMatchNode ? resolveGroupPageApiParams(navMatchNode) : null;
  const portfolioGroup = apiParams?.portfolio_group ?? "";

  // Per-surface controls (persisted per group slug): valuation chart + the two P/L combos.
  // Null until the page's group is known: defaults, nothing stored.
  const surfaceId = (key: string) => (portfolioGroup ? `group.${portfolioGroup}.${key}` : null);
  const valuationPrefs = useSurfacePrefs(surfaceId("valuation"), "day", "3y");
  const perfPrefs = useSurfacePrefs(surfaceId("combos"), "month", "3y");
  // «Valor por posición» has its own Período; its Rango is the P/L chart's, so the pair spans the same days.
  const { period: positionsPeriod, setPeriod: setPositionsPeriod } = useSurfacePrefs(surfaceId("positions"), "month", "3y");
  const positionsPercent = useSurfacePercentMode(surfaceId("positions"));
  // The glance page in its cash form (decided on the server, known from the nav tree before any
  // payload): a group of the cash bucket. Every other non-basket group here is an investment group.
  const cashPage = Boolean(navMatchNode?.cash_glance && !navMatchNode.basket);
  const glancePage = !navMatchNode?.basket;
  const valuationIsDaily = valuationPrefs.period === "day";
  const perfIsDaily = perfPrefs.period === "day";
  const positionsIsDaily = glancePage && positionsPeriod === "day";

  const linkedCardNavChildren = useMemo(
    () => resolveLinkedCardNavChildren(navMatchNode, sidebarNav?.main),
    [navMatchNode, sidebarNav?.main]
  );

  const page = usePortfolioPageData({
    portfolioGroup,
    navNode: navMatchNode ?? null,
    displayUnit,
    pathname,
    sidebarNav,
    placeholderFirstMonth: (shellFirstMonth, snapshotFirstMonth) => shellFirstMonth ?? snapshotFirstMonth,
    shellKeepsFirstChartDate: true,
  });
  // A failed bundle or nav context (each only when it has nothing to show): the strip, the glance
  // blocks, the children table, the rail and the value map all read the nav context.
  const error = page.bundleError ?? page.navCtx.error;
  // The nav context as the page shows it: this unit's, or the one held across a switch (its own
  // unit). The glance blocks and the value map read it; they dim while it is not this unit's.
  const navCtx = page.navCtx.data;
  const navCtxLoading = page.navCtx.loading;
  const {
    contentLoading,
    stripUnit,
    accounts,
    stripIsPlaceholder,
    dashForStrip,
    resolved,
  } = page;

  // The value map replaces the composition chart when this page's node has something to tile
  // (sub-groups or its own accounts); only the real nav-context payload carries it (a cached
  // snapshot's values are placeholders).
  const valueMap = useMemo(
    () => valueMapView(navCtx?.value_map, navCtx?.value_map_color_bounds, portfolioGroup, navCtx?.unit ?? displayUnit),
    [navCtx, portfolioGroup, displayUnit]
  );

  const tableAccounts = useMemo(
    () => accounts,
    [accounts]
  );

  const tableAccountsForPerf = useMemo(
    () =>
      tableAccounts.map((a) => ({
        id: a.id,
        name: a.name,
        category_slug: a.category_slug ?? a.bucket_slug ?? "",
      })),
    [tableAccounts]
  );

  const ts = resolved.ts;
  const groupPerfRaw = resolved.groupPerf;

  const chartCtx = useMemo(
    () => (navMatchNode ? resolveGroupPageChartContext(navMatchNode, ts) : null),
    [navMatchNode, ts]
  );

  // The page's children are the grouped buckets wherever the payload carries them.
  const groupedToggleOn = Boolean(chartCtx?.showGroupedToggle);

  const displayValuationBlock = useMemo(() => {
    if (!ts?.accounts_in_group || !chartCtx) return null;
    return buildDisplayValuationBlock(ts, chartCtx, groupedToggleOn);
  }, [ts, chartCtx, groupedToggleOn]);

  // Day view: per-session lines fetched lazily; series identities/colors reuse the
  // matching monthly block (grouped/ungrouped bucket lines share its synthetic ids).
  // A group whose nav node states no member accounts has no daily series to ask for (the route
  // answers 404 «no accounts for group»): nothing is requested.
  const groupHasNoAccounts = navMatchNode?.member_account_ids?.length === 0;
  const dailyGroup = groupHasNoAccounts ? "" : portfolioGroup;
  // Each held across a unit or range change (a held daily series is drawn, dimmed, in its unit).
  const dailySeries = useHeldDailySeries("group.valuationDaily", 
    { portfolioGroup: dailyGroup || undefined },
    displayUnit,
    timeRangeToDays(valuationPrefs.range),
    valuationIsDaily && dailyGroup !== ""
  );
  // One daily series for the pair: they share the Rango, whichever of them is in Diario.
  const perfDailySeries = useHeldDailySeries("group.perfDaily", 
    { portfolioGroup: dailyGroup || undefined },
    displayUnit,
    timeRangeToDays(perfPrefs.range),
    (perfIsDaily || positionsIsDaily) && dailyGroup !== "",
    { perfLevels: true }
  );
  const valuationDailyPending = dailyPayloadPending(valuationIsDaily && !groupHasNoAccounts, dailySeries);
  const perfDailyPending = dailyPayloadPending(perfIsDaily && !groupHasNoAccounts, perfDailySeries);
  const positionsDailyPending = dailyPayloadPending(positionsIsDaily && !groupHasNoAccounts, perfDailySeries);
  const valuationDailyLoading = valuationIsDaily && !groupHasNoAccounts && dailySeries.loading;
  const perfDailyLoading = perfIsDaily && !groupHasNoAccounts && perfDailySeries.loading;
  const positionsDailyLoading = positionsIsDaily && !groupHasNoAccounts && perfDailySeries.loading;
  const dailyValuationBlock = useMemo(() => {
    if (!valuationIsDaily || valuationDailyPending) return null;
    const daily = dailySeries.data;
    if (!daily) return null;
    // Bucket lines share synthetic ids with the matching monthly grouped block, so the
    // same builder maps them onto that block's series metadata (names/colors/dep keys).
    // `ungrouped_accounts` is only emitted when it differs from `grouped_accounts` —
    // absence with a grouped payload present means both plans resolve to the same buckets.
    const bucketLines = groupedToggleOn
      ? daily.grouped_accounts
      : daily.ungrouped_accounts ?? daily.grouped_accounts;
    const bucketBlock = ts?.nav_grouped_blocks?.[groupedToggleOn ? "grouped" : "ungrouped"];
    if (bucketLines?.length && bucketBlock) {
      return buildDailyValuationBlock({ ...daily, accounts: bucketLines }, bucketBlock);
    }
    return buildDailyValuationBlock(daily, ts?.accounts_in_group ?? null);
  }, [valuationIsDaily, valuationDailyPending, dailySeries.data, groupedToggleOn, ts?.nav_grouped_blocks, ts?.accounts_in_group]);

  const displayProportional = useMemo(() => {
    if (!ts?.group_allocation_proportional || !chartCtx) return null;
    return buildDisplayProportional(ts, chartCtx);
  }, [ts, chartCtx]);

  const displayGroupPerf = useMemo(() => {
    if (!chartCtx) return groupPerfRaw;
    return buildDisplayGroupPerf(groupPerfRaw, chartCtx, groupedToggleOn);
  }, [groupPerfRaw, chartCtx, groupedToggleOn]);

  // Day view: per-day P/L bars keyed by the monthly block's bar metadata; the total and the
  // cumulative areas are the server's (anchored on the group consolidation).
  const dailyGroupPerfPoints = useMemo(() => {
    if (!perfIsDaily || perfDailyPending) return null;
    const daily = perfDailySeries.data;
    if (!daily || !displayGroupPerf?.bar_accounts.length) return null;
    // Same absence-means-identical rule as the valuation block above; the bucket lines'
    // synthetic ids match the mode's monthly bar metadata (`nav_grouped_bars`).
    const bucketLines = groupedToggleOn
      ? daily.grouped_accounts
      : daily.ungrouped_accounts ?? daily.grouped_accounts;
    const lines = bucketLines?.length ? bucketLines : daily.accounts;
    if (!lines?.length) return null;
    return servedDailyPerfComboPoints({
      series: daily,
      lines,
      barAccounts: displayGroupPerf.bar_accounts,
    });
  }, [perfIsDaily, perfDailyPending, perfDailySeries.data, displayGroupPerf, groupedToggleOn]);

  // «Valor por posición» (a cash page's «Saldo por cuenta»): the grouped block's child lines
  // stacked, at its own period. Day: the pair's daily payload's bucket
  // lines mapped onto the monthly grouped block's metadata, as the valuation chart does.
  const positionsBlock = useMemo((): TimeseriesBlock | null => {
    if (!glancePage) return null;
    if (positionsIsDaily) {
      if (positionsDailyPending) return null;
      const daily = perfDailySeries.data;
      if (!daily) return null;
      const bucketBlock = ts?.nav_grouped_blocks?.grouped;
      if (daily.grouped_accounts?.length && bucketBlock) {
        return buildDailyValuationBlock({ ...daily, accounts: daily.grouped_accounts }, bucketBlock);
      }
      return buildDailyValuationBlock(daily, ts?.accounts_in_group ?? null);
    }
    if (!displayValuationBlock) return null;
    return positionsPeriod === "year" ? rollupTimeseriesBlockYearEnd(displayValuationBlock) : displayValuationBlock;
  }, [
    glancePage,
    positionsIsDaily,
    positionsDailyPending,
    perfDailySeries.data,
    ts?.nav_grouped_blocks,
    ts?.accounts_in_group,
    displayValuationBlock,
    positionsPeriod,
  ]);
  const positionsProportional = useMemo(() => {
    if (!glancePage) return null;
    if (!positionsIsDaily) return displayProportional;
    if (positionsDailyPending) return null;
    const daily = perfDailySeries.data;
    if (!daily) return null;
    if (daily.grouped_proportional?.series.length) return daily.grouped_proportional;
    return daily.proportional ?? null;
  }, [glancePage, positionsIsDaily, positionsDailyPending, perfDailySeries.data, displayProportional]);

  const chartColorSlug = (chartCtx?.chartColorSlug ?? portfolioGroup) as AssetGroupSlug | "crypto";
  const pieAllocationSlug = (chartCtx?.pieAllocationSlug ?? portfolioGroup) as AssetGroupSlug;

  const charts = usePortfolioGroupCharts({
    displayValuationBlock,
    displayGroupPerf,
    valuationIsYearly: valuationPrefs.period === "year",
    perfYearlyRange: perfPrefs.period === "year" ? perfPrefs.range : null,
    chartColorSlug,
    pieAllocationSlug,
    colorPlanGroupSlug: chartCtx?.colorPlanGroupSlug ?? "inversiones",
    groupColorRgb: navMatchNode?.color_rgb,
    navGroupSlug: navMatchNode?.slug,
  });

  // Each chart is formatted in the unit of the payload it draws (a held one keeps its own).
  const valuationUnit = valuationIsDaily ? (dailySeries.data?.unit ?? ts.unit) : ts.unit;
  const perfUnit = perfIsDaily ? (perfDailySeries.data?.unit ?? ts.unit) : (groupPerfRaw?.unit ?? ts.unit);
  const positionsUnit = positionsIsDaily ? (perfDailySeries.data?.unit ?? ts.unit) : ts.unit;

  // What each chart reads together, on the charts' slow clock under live prices
  // (`liveChartCadence.ts`), as on the dashboard; the controls and colour functions keep their
  // identity, so a memoized chart renders only when its held value or its own state changes.
  // Each key names the group: one page instance serves every group, and another group's cached
  // payload must never wait behind this one's.
  const valuationLoading = contentLoading || valuationDailyLoading;
  const perfLoading = contentLoading || perfDailyLoading;
  const positionsLoading = contentLoading || positionsDailyLoading;
  const valuationBlockNow = (valuationIsDaily ? dailyValuationBlock : charts.valuationBlockForChart) ?? EMPTY_VALUATION_BLOCK;
  const valuationLive = useMemo(
    () => ({ block: valuationBlockNow, unit: valuationUnit }),
    [valuationBlockNow, valuationUnit]
  );
  const valuationChart = useLiveChartValue(
    valuationLive,
    `${portfolioGroup}|${valuationPrefs.period}|${valuationPrefs.range}|${valuationUnit}|${valuationBlockNow.points.length ? "points" : "empty"}`,
    !valuationLoading
  );
  const perfGranularity = perfIsDaily ? "day" : perfPrefs.period === "year" ? "year" : "month";
  const perfPointsNow = (perfIsDaily ? dailyGroupPerfPoints : charts.groupPerfForChart?.points) ?? NO_PERF_POINTS;
  const barSeries = useStructuralValue(charts.groupPerfBarSeries);
  const perfLive = useMemo(
    () => ({ points: perfPointsNow, unit: perfUnit, barSeries }),
    [perfPointsNow, perfUnit, barSeries]
  );
  const perfChart = useLiveChartValue(
    perfLive,
    `${portfolioGroup}|${perfPrefs.period}|${perfPrefs.range}|${perfUnit}|${perfPointsNow.length ? "points" : "empty"}`,
    !perfLoading
  );
  const plAbsent = groupPerfAbsent({
    loading: contentLoading,
    barSeriesCount: charts.groupPerfBarSeries.length,
    granularity: perfGranularity,
    pointsCount: perfPointsNow.length,
  });
  const positionsLive = useMemo(
    () => ({ block: positionsBlock, proportional: positionsProportional, unit: positionsUnit }),
    [positionsBlock, positionsProportional, positionsUnit]
  );
  const positionsChart = useLiveChartValue(
    positionsLive,
    `${portfolioGroup}|${positionsPeriod}|${perfPrefs.range}|${positionsUnit}|${positionsBlock?.points.length ? "points" : "empty"}|${positionsProportional ? "shares" : "none"}`,
    !positionsLoading
  );
  const valueMapChart = useLiveChartValue(valueMap, `${portfolioGroup}|${valueMap.unit}|${valueMap.root ? "root" : (valueMap.empty ?? "none")}`, !navCtxLoading);
  // The band draws the group's own total and its aportes only (the children are the pair's).
  const bandTotalBlock = useMemo(
    (): TimeseriesBlock => ({
      ...valuationChart.block,
      accounts: (valuationChart.block.accounts ?? []).filter((a) => a.dataKey === GROUP_TAB_VAL_TOTAL),
    }),
    [valuationChart.block]
  );
  const stableChartCtx = useStructuralValue(chartCtx);
  const maps = useStableColorMaps(charts.groupColorMaps);
  const lineColor = useCallback(
    (line: TimeseriesAccountLine) =>
      maps.byDataKey.get(line.dataKey) ??
      maps.byAccountId.get(line.account_id) ??
      chartStrokeFromRgbTriplet(line.color_rgb),
    [maps]
  );
  const rowColor = useCallback(
    (row: GroupGlanceRowDto) =>
      (row.chart_line_account_id != null ? maps.byAccountId.get(row.chart_line_account_id) : undefined) ??
      chartStrokeFromRgbTriplet(row.color_rgb),
    [maps]
  );
  const { chartColorSlug: chartsColorSlug, pieAllocationSlug: chartsPieSlug } = charts;
  const shareColor = useCallback(
    (line: ProportionalSeriesLineDto) =>
      groupTabPieSliceFill(chartsColorSlug, maps, line.account_id ?? Number(line.dataKey), {
        allocationBucketSlug: chartsPieSlug,
      }),
    [chartsColorSlug, maps, chartsPieSlug]
  );
  const valuationControls = useMemo(
    () => (
      <SurfaceControls
        period={valuationPrefs.period}
        onPeriodChange={valuationPrefs.setPeriod}
        range={valuationPrefs.range}
        onRangeChange={valuationPrefs.setRange}
      />
    ),
    [valuationPrefs.period, valuationPrefs.setPeriod, valuationPrefs.range, valuationPrefs.setRange]
  );
  // The P/L chart's Período and the pair's shared Rango.
  const perfControls = useMemo(
    () => (
      <SurfaceControls
        period={perfPrefs.period}
        onPeriodChange={perfPrefs.setPeriod}
        range={perfPrefs.range}
        onRangeChange={perfPrefs.setRange}
      />
    ),
    [perfPrefs.period, perfPrefs.setPeriod, perfPrefs.range, perfPrefs.setRange]
  );
  const plShown = !cashPage && !plAbsent;
  const percentToggleTitle = t(
    cashPage ? "groupPage.cashGlance.percentToggleTitle" : "groupPage.investmentGlance.percentToggleTitle"
  );
  const percentToggleLabel = t("groupPage.investmentGlance.percentToggle");
  const { percent: positionsPercentOn, setPercent: setPositionsPercent } = positionsPercent;
  const positionsControls = useMemo(() => {
    const percentToggle = (
      <span className="surface-controls">
        <span className="surface-controls__set">
          <Tooltip content={percentToggleTitle}>
            <button
              type="button"
              className={positionsPercentOn ? "is-on" : undefined}
              aria-pressed={positionsPercentOn}
              onClick={() => setPositionsPercent(!positionsPercentOn)}
            >
              {percentToggleLabel}
            </button>
          </Tooltip>
        </span>
      </span>
    );
    // The shared Rango is on the P/L title row, or here when the P/L chart is not drawn.
    return (
      <>
        {percentToggle}
        <SurfaceControls
          period={positionsPeriod}
          onPeriodChange={setPositionsPeriod}
          range={plShown ? undefined : perfPrefs.range}
          onRangeChange={plShown ? undefined : perfPrefs.setRange}
        />
      </>
    );
  }, [
    positionsPercentOn,
    setPositionsPercent,
    percentToggleTitle,
    percentToggleLabel,
    plShown,
    positionsPeriod,
    setPositionsPeriod,
    perfPrefs.range,
    perfPrefs.setRange,
  ]);

  const title = navMatchNode ? resolveNavTreeLabel(navMatchNode) : "";
  const err = error instanceof Error ? error.message : error ? t("common.loadFailed") : null;

  if (navSettled && (!navMatchNode || !portfolioGroup)) {
    return <GroupNotFound />;
  }
  // The nav tree decides which page this is (an investment, cash or basket glance); until it is in
  // (the boot waits for it, so a slow server) the page draws its blank title, never a guessed layout.
  if (!navMatchNode) {
    return (
      <main>
        <PageTitleRow title="" />
      </main>
    );
  }

  if (err) {
    return (
      <main>
        <LoadError error={error} title={title} />
      </main>
    );
  }

  const portfolio =
    navMatchNode && dashForStrip
      ? {
        navNode: navMatchNode,
        groupSlug: portfolioGroup,
        dash: dashForStrip,
        unit: stripUnit,
        // Dimmed until the strip's own live figures land, whatever the rest of the page is doing.
        placeholderPhase: stripIsPlaceholder,
        linkedCardNavChildren,
      }
      : null;
  const exportSlot = <ExportToolbarButton exportPath={`/api/groups/${portfolioGroup}/export.xlsx`} />;

  // A basket group (declared on the group, known from the nav tree before any payload): the
  // position page's layout, with the same charts and tables. The rail reads the nav context's
  // `basket_glance` (this page's own nav-context request, keyed on the unit).
  if (navMatchNode?.basket) {
    return (
      <BasketGroupPage
        title={title}
        groupSlug={portfolioGroup}
        glance={navCtx?.basket_glance ?? undefined}
        glanceLoading={navCtxLoading || navCtx?.basket_glance == null}
        pendingMembers={navMatchNode.member_account_ids?.length ?? 0}
        loading={contentLoading}
        portfolio={portfolio}
        tableAccounts={tableAccountsForPerf}
        exportSlot={exportSlot}
        valuationChart={
          <GroupValuationChart
            block={valuationChart.block}
            displayUnit={valuationChart.unit}
            xAxisGranularity={valuationIsDaily ? "day" : valuationPrefs.period === "year" ? "year" : "month"}
            timeRange={valuationPrefs.range}
            controls={valuationControls}
            includeAccumulatedLines
            chartColorSlug={charts.chartColorSlug}
            colorPlanGroupSlug={charts.colorPlanGroupSlug}
            chartCtx={stableChartCtx}
            groupColorRgb={navMatchNode.color_rgb}
            hideLegend
            loading={valuationLoading}
          />
        }
        plChart={
          plAbsent ? null : (
            <GroupPlCombo
              title={t("accountDetail.positionGlance.plMonthlyTitle")}
              titleAs="h2"
              points={perfChart.points}
              displayUnit={perfChart.unit}
              xAxisGranularity={perfGranularity}
              timeRange={perfPrefs.range}
              controls={perfControls}
              barSeries={perfChart.barSeries}
              groupTotalStroke={charts.groupTotalStroke}
              loading={perfLoading}
            />
          )
        }
      />
    );
  }

  // Every other group of these routes is a glance page; a settled nav node that is neither is a
  // tree the server did not mark, not something to draw another way.
  // (A tree from a server older than `cash_glance` states neither: the page keeps its pending
  // frame until the client reloads onto the deployed build.)
  if (navSettled && navMatchNode && navMatchNode.investment_glance === false && navMatchNode.cash_glance === false) {
    throw new Error(`Group page ${navMatchNode.slug}: neither a basket, an investment group nor a cash group`);
  }

  // An investment group (at or under «Inversiones») or a cash group: the glance layout, with the
  // same charts and tables. The title, strip and table read the nav context's `group_glance`.
  // Before the nav tree is in (a first-ever visit) the page is its pending frame.
  {
    const glance = navCtx?.group_glance ?? undefined;
    const glanceLoading = navCtxLoading || navCtx?.group_glance == null;
    // The pending table's rows: the server's `glance_rows` of each level (the loaded table's rows
    // in its order, sold-out, liquidated and linked-cards rows included, ranked by yesterday's
    // values), so the rows neither reorder nor appear when the glance lands; a row the sidebar tree
    // holds takes its label and its own rows from its nav node.
    const pendingTreeOf = (parent: NavTreeNodeDto): GlancePendingNode[] => {
      const navChildren = parent.children.filter((c) => c.expense_account_id == null);
      const keyOf = (c: NavTreeNodeDto) => (c.account_id != null ? `a:${c.account_id}` : `g:${c.slug}`);
      const fromNav = (c: NavTreeNodeDto): GlancePendingNode => ({
        key: keyOf(c),
        label: resolveNavTreeLabel(c),
        children: pendingTreeOf(c),
      });
      if (!parent.glance_rows) return navChildren.map(fromNav);
      const byKey = new Map(navChildren.map((c) => [keyOf(c), c]));
      return parent.glance_rows.map((row) => {
        const node = byKey.get(row.key);
        if (node) return fromNav(node);
        const label = row.label_i18n_key
          ? t(row.label_i18n_key, row.count != null ? { count: row.count } : undefined)
          : row.label;
        return { key: row.key, label, sold: row.held === false, children: [] };
      });
    };
    const pendingTree = navMatchNode ? pendingTreeOf(navMatchNode) : [];
    const positionsTitle = t(
      cashPage ? "groupPage.cashGlance.balanceByAccount" : "groupPage.investmentGlance.positionsChartTitle"
    );
    return (
      <InvestmentGroupPage
        cash={cashPage}
        title={title}
        glance={glance}
        glanceLoading={glanceLoading}
        slug={portfolioGroup}
        pendingTree={pendingTree}
        loading={contentLoading}
        portfolio={portfolio}
        tableAccounts={tableAccountsForPerf}
        exportSlot={exportSlot}
        colorForRow={rowColor}
        totalColor={charts.groupTotalStroke}
        valuationChart={
          <GroupValuationChart
            title={cashPage ? t("groupPage.cashGlance.balanceTitle") : undefined}
            block={bandTotalBlock}
            displayUnit={valuationChart.unit}
            xAxisGranularity={valuationIsDaily ? "day" : valuationPrefs.period === "year" ? "year" : "month"}
            timeRange={valuationPrefs.range}
            controls={valuationControls}
            includeAccumulatedLines={!cashPage}
            chartColorSlug={charts.chartColorSlug}
            colorPlanGroupSlug={charts.colorPlanGroupSlug}
            chartCtx={stableChartCtx}
            groupColorRgb={navMatchNode?.color_rgb}
            hideLegend
            loading={valuationLoading}
          />
        }
        valueMap={
          <ValueMapPanel
            title=""
            surfaceId={`group.${portfolioGroup}.map`}
            root={valueMapChart.root}
            bounds={valueMapChart.bounds}
            empty={valueMapChart.empty}
            unit={valueMapChart.unit}
            loading={navCtxLoading}
          />
        }
        positionsChart={
          positionsPercentOn ? (
            <ProportionalAreaChart
              title={positionsTitle}
              block={positionsChart.proportional}
              xAxisGranularity={positionsPeriod}
              timeRange={perfPrefs.range}
              controls={positionsControls}
              loading={positionsLoading}
              hideLegend
              colorFor={shareColor}
            />
          ) : (
            <StackedValueAreaChart
              title={positionsTitle}
              block={positionsChart.block}
              displayUnit={positionsChart.unit}
              xAxisGranularity={positionsPeriod}
              timeRange={perfPrefs.range}
              controls={positionsControls}
              loading={positionsLoading}
              colorFor={lineColor}
              hideDeposits={cashPage}
            />
          )
        }
        plChart={
          plShown ? (
            <GroupPlCombo
              title={t("accountDetail.positionGlance.plMonthlyTitle")}
              titleAs="h2"
              controls={perfControls}
              points={perfChart.points}
              displayUnit={perfChart.unit}
              xAxisGranularity={perfGranularity}
              timeRange={perfPrefs.range}
              barSeries={perfChart.barSeries}
              groupTotalStroke={charts.groupTotalStroke}
              hideLegend
              loading={perfLoading}
            />
          ) : null
        }
      />
    );
  }
}

/** An unknown group slug: says so, and counts the view under `/404` in the usage log. */
function GroupNotFound() {
  const { t } = useTranslation();
  useMarkUsagePageNotFound();
  return (
    <main>
      <LoadError error={null} line={t("groupPage.notFound")} message={t("groupPage.notFound")} />
    </main>
  );
}
