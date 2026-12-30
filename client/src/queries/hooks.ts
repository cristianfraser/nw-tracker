import type { RefundLineRef } from "../refundLinkDraft";
import type { RecolorDefaults } from "nw-tracker-contracts/requests/accounts";
import type { ChartReferenceLineCreate } from "nw-tracker-contracts/requests/referenceLines";
import { keepPreviousData, useInfiniteQuery, useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useEffect, useMemo } from "react";
import { api } from "../api";
import { queryReadsMovedPrice } from "../liveInputs";
import {
  fetchAccountsByPortfolioGroup,
  fetchDashboardBundle,
  fetchDashboardNavContext,
  fetchDashboardNavSnapshot,
  fetchPortfolioGroupBundle,
} from "./fetchers";
import {
  DISPLAY_UNIT_QUERY_BEHAVIOR,
  DISPLAY_UNIT_STALE_MS,
  sameEntityPlaceholder,
} from "./displayUnitQueries";
import { queryKeys, type AccountFlowsScope, type DisplayUnit } from "./keys";
import { invalidateResources, resources } from "./resources";
import { useHeldUnitQuery, type HeldUnitQuery } from "./heldUnitPayload";
import { buildGroupPageShellFromNav } from "../placeholders/groupPageShellFromNav";
import type { DailySeriesResponse, ExpensesSpentParams, NavTreeNodeDto } from "../types";
import { setCurrencyRegistry } from "../format";
import type { DashboardBundle, DashboardNavContext, PortfolioGroupBundle } from "./fetchers";
import type { CardAccountsJoin } from "nw-tracker-contracts/requests/creditCard";
import type { DashboardClocksPut } from "nw-tracker-contracts/requests/dashboardClocks";
import { clocksRefetchDelayMs } from "../dashboardClocks";

/*
 * A display-unit query is drawn through `useHeldX` (the query as a surface shows it across a unit
 * switch, `heldUnitPayload.ts`), whose first argument is the call site's surface id; key, fetcher,
 * `enabled` and the query's cadence are stated once, in the hook (in an options function when a
 * raw `useX` shares them: only where something reads the query without drawing it, a warm-up).
 * The bundles, series, tables, glances and the flows overview refetch on
 * `DISPLAY_UNIT_QUERY_BEHAVIOR`; the other flows,
 * expenses, market and rates pages keep react-query's defaults (the ticker and watchlist their
 * minute poll).
 */

function dashboardBundleOptions(unit: DisplayUnit, enabled: boolean) {
  const queryKey = queryKeys.dashboard(unit);
  return {
    queryKey,
    queryFn: () => fetchDashboardBundle(unit),
    enabled,
    ...DISPLAY_UNIT_QUERY_BEHAVIOR,
  };
}

export function useHeldDashboardBundle(surface: string, unit: DisplayUnit): HeldUnitQuery<DashboardBundle> {
  return useHeldUnitQuery(dashboardBundleOptions(unit, true), unit, surface);
}

function dashboardOverviewDailyOptions(unit: DisplayUnit, days: number, enabled: boolean) {
  const queryKey = queryKeys.dashboardOverviewDaily(unit, days);
  return {
    queryKey,
    queryFn: () => api.dashboardOverviewDaily(unit, days),
    enabled,
    ...DISPLAY_UNIT_QUERY_BEHAVIOR,
  };
}

export function useHeldDashboardOverviewDaily(surface: string, unit: DisplayUnit, days: number, enabled: boolean) {
  return useHeldUnitQuery(dashboardOverviewDailyOptions(unit, days, enabled), unit, surface);
}

function dashboardHeroSeriesOptions(unit: DisplayUnit, days: number, enabled: boolean) {
  return {
    queryKey: queryKeys.dashboardHeroSeries(unit, days),
    queryFn: () => api.dashboardHeroSeries(unit, days),
    enabled,
    ...DISPLAY_UNIT_QUERY_BEHAVIOR,
  };
}

/** The net-worth hero's sparkline over `days`, held across a unit or window change in its own unit. */
export function useHeldDashboardHeroSeries(surface: string, unit: DisplayUnit, days: number, enabled: boolean) {
  return useHeldUnitQuery(dashboardHeroSeriesOptions(unit, days, enabled), unit, surface);
}

/**
 * The person's world clocks (`GET /api/dashboard/clocks`). Read again at the earliest next edge a
 * shown clock's market names (`clocksRefetchDelayMs`), never polled; a data write refetches it like
 * any query (its response reads no live price).
 */
export function useDashboardClocks(enabled = true) {
  const queryClient = useQueryClient();
  const q = useQuery({ queryKey: queryKeys.dashboardClocks(), queryFn: () => api.dashboardClocks(), enabled });
  const { data, dataUpdatedAt } = q;
  useEffect(() => {
    if (!enabled || !data) return;
    const delay = clocksRefetchDelayMs(data.clocks, Date.now());
    if (delay == null) return;
    const id = setTimeout(() => void queryClient.invalidateQueries({ queryKey: queryKeys.dashboardClocks() }), delay);
    return () => clearTimeout(id);
    // dataUpdatedAt: an equal answer (still naming a past edge) keeps its object, and must re-arm.
  }, [data, dataUpdatedAt, enabled, queryClient]);
  return q;
}

/** The home net-worth chart's reference lines; read only while their dialog is open. */
export function useChartReferenceLines(enabled: boolean) {
  return useQuery({ queryKey: queryKeys.chartReferenceLines(), queryFn: () => api.chartReferenceLines(), enabled });
}

export function useCreateChartReferenceLine() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: ChartReferenceLineCreate) => api.createChartReferenceLine(body),
    onSuccess: () => void invalidateResources(queryClient, resources.chartReferenceLines()),
  });
}

export function useDeleteChartReferenceLine() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => api.deleteChartReferenceLine(id),
    onSuccess: () => void invalidateResources(queryClient, resources.chartReferenceLines()),
  });
}

/** The markets a clock may follow (Settings «Clocks»): a fixed server list. */
export function useMarkets(enabled = true) {
  return useQuery({ queryKey: queryKeys.markets(), queryFn: () => api.markets(), enabled, staleTime: Infinity });
}

/** Stores the whole clock list (Settings «Clocks»); the answer is the GET payload. */
export function useSaveDashboardClocks() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: DashboardClocksPut) => api.putDashboardClocks(body),
    onSuccess: (data) => queryClient.setQueryData(queryKeys.dashboardClocks(), data),
  });
}

export type DailySeriesScope = { portfolioGroup?: string; accountId?: number };

function dailySeriesScopeKey(scope: DailySeriesScope): string {
  return scope.portfolioGroup
    ? `pg:${scope.portfolioGroup}`
    : scope.accountId != null
      ? `account:${scope.accountId}`
      : "";
}

function dailySeriesOptions(
  scope: DailySeriesScope,
  unit: DisplayUnit,
  days: number,
  enabled: boolean,
  opts?: { perfLevels?: boolean }
) {
  const scopeKey = dailySeriesScopeKey(scope);
  const perfLevels = opts?.perfLevels === true;
  const queryKey = queryKeys.dailySeries(scopeKey, perfLevels ? "perf" : "base", unit, days);
  return {
    queryKey,
    queryFn: () => api.dailySeries(unit, scope, days, { perfLevels }),
    enabled: enabled && scopeKey !== "",
    ...DISPLAY_UNIT_QUERY_BEHAVIOR,
  };
}

/**
 * Daily series for one group page or account (day period view: chart + detalle por día), as a
 * surface shows it: held across a unit or range change, in its own unit. `perfLevels` asks for the
 * day-mode P/L levels (`perf_levels`) the P/L combos pick.
 */
export function useHeldDailySeries(
  surface: string,
  scope: DailySeriesScope,
  unit: DisplayUnit,
  days: number,
  enabled = true,
  opts?: { perfLevels?: boolean }
): HeldUnitQuery<DailySeriesResponse> {
  return useHeldUnitQuery(dailySeriesOptions(scope, unit, days, enabled, opts), unit, surface);
}

function dashboardNavContextOptions(unit: DisplayUnit, root: string | null, enabled: boolean) {
  const queryKey = queryKeys.dashboardNav(root ?? "", unit);
  return {
    queryKey,
    queryFn: () => fetchDashboardNavContext(unit, root!),
    enabled: enabled && root != null,
    ...DISPLAY_UNIT_QUERY_BEHAVIOR,
  };
}

/**
 * One page's nav context (`root` = the page's nav node slug; null = not known yet, nothing
 * fetched), held across a unit switch in its own unit.
 */
export function useHeldDashboardNavContext(
  surface: string,
  unit: DisplayUnit,
  root: string | null,
  enabled: boolean
): HeldUnitQuery<DashboardNavContext> {
  return useHeldUnitQuery(dashboardNavContextOptions(unit, root, enabled), unit, surface);
}

const DASHBOARD_NAV_SNAPSHOT_STALE_MS = 10 * 60_000;

/** Home card strip shape (accounts + layout). */
export function useDashboardNavSnapshot(unit: DisplayUnit, enabled = true) {
  return useQuery({
    queryKey: queryKeys.dashboardNavSnapshot(unit),
    queryFn: () => fetchDashboardNavSnapshot(unit),
    enabled,
    // Keyed on the unit: a unit change holds nothing (a CLP snapshot has no USD fields).
    ...DISPLAY_UNIT_QUERY_BEHAVIOR,
    staleTime: DASHBOARD_NAV_SNAPSHOT_STALE_MS,
    gcTime: DASHBOARD_NAV_SNAPSHOT_STALE_MS,
  });
}

function groupConsolidatedTablesOptions(portfolioGroup: string, unit: DisplayUnit, enabled: boolean) {
  const queryKey = queryKeys.groupConsolidatedTables(portfolioGroup, unit);
  return {
    queryKey,
    queryFn: () => api.groupConsolidatedTables(portfolioGroup, unit),
    enabled: enabled && Boolean(portfolioGroup),
    ...DISPLAY_UNIT_QUERY_BEHAVIOR,
  };
}

export function useHeldGroupConsolidatedTables(surface: string, portfolioGroup: string, unit: DisplayUnit, enabled: boolean) {
  return useHeldUnitQuery(groupConsolidatedTablesOptions(portfolioGroup, unit, enabled), unit, surface);
}

function groupPeriodReturnsOptions(portfolioGroup: string, unit: DisplayUnit, enabled: boolean) {
  const queryKey = queryKeys.groupPeriodReturns(portfolioGroup, unit);
  return {
    queryKey,
    queryFn: () => api.groupPeriodReturns(portfolioGroup, unit),
    enabled: enabled && Boolean(portfolioGroup),
    ...DISPLAY_UNIT_QUERY_BEHAVIOR,
  };
}

export function useHeldGroupPeriodReturns(surface: string, portfolioGroup: string, unit: DisplayUnit, enabled: boolean) {
  return useHeldUnitQuery(groupPeriodReturnsOptions(portfolioGroup, unit, enabled), unit, surface);
}

/**
 * One server page of the consolidated detalle table (dashboard net_worth), as the table shows it:
 * held across a unit, page or period change. `installmentMode`: the expense mode net worth's
 * income and expenses are counted in.
 */
export function useHeldGroupConsolidatedMonthlyPage(
  surface: string,
  portfolioGroup: string,
  unit: DisplayUnit,
  period: "month" | "year",
  page: number,
  pageSize: number,
  enabled: boolean,
  installmentMode: "split" | "total"
) {
  const queryKey = queryKeys.groupConsolidatedMonthlyPage(portfolioGroup, unit, period, page, pageSize, installmentMode);
  return useHeldUnitQuery(
    {
      queryKey,
      queryFn: () => api.groupConsolidatedMonthly(portfolioGroup, unit, { page, pageSize, period, installmentMode }),
      enabled: enabled && Boolean(portfolioGroup),
      ...DISPLAY_UNIT_QUERY_BEHAVIOR,
    },
    unit,
    surface
  );
}

/** `GET /api/accounts?portfolio_group=…` — group/dashboard page shape (account list). */
export function useAccountsByPortfolioGroup(
  portfolioGroup: string,
  unit: DisplayUnit,
  enabled = true
) {
  return useQuery({
    queryKey: queryKeys.accountsByPortfolioGroup(portfolioGroup, unit),
    queryFn: () => fetchAccountsByPortfolioGroup(portfolioGroup, unit),
    enabled: enabled && Boolean(portfolioGroup),
    ...DISPLAY_UNIT_QUERY_BEHAVIOR,
    placeholderData: sameEntityPlaceholder(queryKeys.accountsByPortfolioGroup(portfolioGroup, unit)),
    staleTime: DISPLAY_UNIT_STALE_MS,
    gcTime: DISPLAY_UNIT_STALE_MS,
  });
}

/** A group page's bundle as the page shows it: held across a unit switch, in its own unit. */
export function useHeldPortfolioGroupBundle(surface: string, opts: {
  portfolio_group: string;
  unit: DisplayUnit;
  enabled?: boolean;
}): HeldUnitQuery<PortfolioGroupBundle> {
  return useHeldUnitQuery(portfolioGroupBundleOptions(useQueryClient(), opts), opts.unit, surface);
}

function portfolioGroupBundleOptions(
  queryClient: ReturnType<typeof useQueryClient>,
  opts: { portfolio_group: string; unit: DisplayUnit; enabled?: boolean }
) {
  const { portfolio_group, unit, enabled = true } = opts;
  const queryKey = queryKeys.portfolioGroup(portfolio_group, unit);
  return {
    queryKey,
    queryFn: () => fetchPortfolioGroupBundle({ portfolio_group, unit }, queryClient),
    enabled: enabled && Boolean(portfolio_group),
    ...DISPLAY_UNIT_QUERY_BEHAVIOR,
  };
}

const GROUP_PAGE_SHELL_STALE_MS = 10 * 60_000;

/** Local-only group shape for cards, synthesized from the nav node. */
export function useGroupPageShell(opts: {
  portfolioGroup: string;
  unit: DisplayUnit;
  navNode: NavTreeNodeDto | null | undefined;
  enabled?: boolean;
}) {
  const { portfolioGroup, unit, navNode, enabled = true } = opts;
  return useQuery({
    queryKey: queryKeys.groupPageShell(portfolioGroup, unit),
    queryFn: () => buildGroupPageShellFromNav(navNode!),
    enabled: enabled && Boolean(portfolioGroup && navNode),
    ...DISPLAY_UNIT_QUERY_BEHAVIOR,
    placeholderData: sameEntityPlaceholder(queryKeys.groupPageShell(portfolioGroup, unit)),
    staleTime: GROUP_PAGE_SHELL_STALE_MS,
    gcTime: GROUP_PAGE_SHELL_STALE_MS,
  });
}

function sidebarNavOptions() {
  return {
    queryKey: queryKeys.sidebarNav(),
    queryFn: () => api.sidebarNav(),
    staleTime: 60_000,
    refetchOnMount: true,
  };
}

export function useSidebarNav() {
  return useQuery(sidebarNavOptions());
}

/**
 * The nav tree decides every page's shape (which glance page a group opens, which page an account
 * opens, the real-estate and mortgage layouts, the sidebar): the boot waits up to `maxWaitMs` for
 * it before the first render (`main.tsx`; `index.html` preloads it), so a page first paints its
 * own layout. A slower tree leaves the pages to draw their blank title until it lands.
 */
export async function waitForSidebarNav(queryClient: QueryClient, maxWaitMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, maxWaitMs);
  });
  // A failed fetch is the page's to show (the query keeps its error); the boot just renders.
  const fetched = queryClient.prefetchQuery(sidebarNavOptions()).catch(() => undefined);
  await Promise.race([fetched, timeout]);
  clearTimeout(timer);
}

export function usePanelNetWorthTree() {
  return useQuery({
    queryKey: queryKeys.panelNetWorthTree(),
    queryFn: () => api.panelNetWorthTree(),
    staleTime: 60_000,
  });
}

/** What new default colours would change, given the older rows ticked; the last answer stays while a tick loads. */
export function useRecolorPreview(ticked: RecolorDefaults) {
  return useQuery({
    queryKey: queryKeys.recolorPreview(ticked),
    queryFn: () => api.recolorPreview(ticked),
    placeholderData: keepPreviousData,
    staleTime: 0,
  });
}

/** The carriers a delivery can be set to, read when its «Carrier and number» form opens. */
export function useShipmentCarriers(enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.shipmentCarriers(),
    queryFn: () => api.shipmentCarriers(),
    enabled,
    staleTime: 10 * 60_000,
  });
}

export function useAccountsAll() {
  return useQuery({
    queryKey: queryKeys.accountsAll(),
    queryFn: () => api.accountsAll(),
    staleTime: 60_000,
  });
}

/**
 * The loaded currencies (`GET /api/currencies`): the display-unit picker's options and every
 * money format's symbol and minor digits (recorded in `format.ts` as they arrive).
 */
/** The off-hours prices switch (server state: every tab and device reads the same). */
export function useOffHoursPricesSetting() {
  return useQuery({
    queryKey: queryKeys.offHoursPricesSetting(),
    queryFn: () => api.offHoursPricesSetting(),
    staleTime: 60_000,
  });
}

/** Stores the switch, then refetches every query that read the mode (`$mode`); other tabs follow the stamp. */
export function useSetOffHoursPrices() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (enabled: boolean) => api.putOffHoursPricesSetting({ enabled }),
    onSuccess: (data) => {
      queryClient.setQueryData(queryKeys.offHoursPricesSetting(), data);
      const moves = { all: false, tickers: [], fx: [], dimming: false, data: false, mode: true };
      void queryClient.invalidateQueries({ predicate: (q) => queryReadsMovedPrice(q.state.data, moves) });
    },
  });
}

export function useCurrencies() {
  return useQuery({
    queryKey: queryKeys.currencies(),
    queryFn: async () => {
      const data = await api.currencies();
      setCurrencyRegistry(data.currencies);
      return data;
    },
    staleTime: Infinity,
  });
}

const MARKET_TICKER_MS = 60_000;

function marketTickerOptions(unit: DisplayUnit) {
  return {
    queryKey: queryKeys.marketTicker(unit),
    queryFn: () => api.marketTicker(unit),
    staleTime: MARKET_TICKER_MS,
    refetchInterval: MARKET_TICKER_MS,
  };
}

/** Marquee snapshot in the display unit (values convert server-side; the key carries the unit);
 * the raw query, for a page that only warms it. */
export function useMarketTicker(unit: DisplayUnit) {
  return useQuery(marketTickerOptions(unit));
}

/** {@link useMarketTicker} as the marquee shows it: held across a unit switch, in its own unit. */
export function useHeldMarketTicker(surface: string, unit: DisplayUnit) {
  return useHeldUnitQuery(marketTickerOptions(unit), unit, surface);
}

/** The watchlist page in the display unit, held across a unit switch, in its own unit. */
export function useHeldWatchlist(surface: string, unit: DisplayUnit) {
  return useHeldUnitQuery(
    {
      queryKey: queryKeys.watchlist(unit),
      queryFn: () => api.watchlist(unit),
      staleTime: MARKET_TICKER_MS,
      refetchInterval: MARKET_TICKER_MS,
    },
    unit,
    surface
  );
}

/**
 * Yahoo's matches for the watchlist add box. `query` is the caller's debounced text; nothing
 * is asked until it has a character.
 */
export function useWatchlistSymbolSearch(query: string) {
  const q = query.trim();
  return useQuery({
    queryKey: queryKeys.watchlistSymbolSearch(q),
    queryFn: () => api.searchWatchlistSymbols(q),
    enabled: q.length > 0,
    staleTime: 5 * 60_000,
  });
}

function invalidateWatchlistQueries(queryClient: ReturnType<typeof useQueryClient>): void {
  void invalidateResources(queryClient, resources.watchlist());
}

export function usePatchWatchlistMarquee() {
  const queryClient = useQueryClient();
  type Snapshot = [readonly unknown[], import("../types").WatchlistResponse | undefined][];
  return useMutation({
    mutationFn: ({ id, show_in_marquee }: { id: number; show_in_marquee: number }) =>
      api.patchWatchlistRow(id, { show_in_marquee }),
    onMutate: async ({ id, show_in_marquee }) => {
      // Both units' copies get the optimistic flag, whichever the page is showing.
      await queryClient.cancelQueries({ queryKey: queryKeys.watchlistAll() });
      const prev: Snapshot = queryClient.getQueriesData<import("../types").WatchlistResponse>({
        queryKey: queryKeys.watchlistAll(),
      });
      const patchRow = (rows: import("../types").WatchlistRow[]) =>
        rows.map((r) => (r.id === id ? { ...r, show_in_marquee } : r));
      queryClient.setQueriesData<import("../types").WatchlistResponse>(
        { queryKey: queryKeys.watchlistAll() },
        (data) => (data ? { ...data, app: patchRow(data.app), manual: patchRow(data.manual) } : data)
      );
      return { prev };
    },
    onError: (_err, _vars, ctx) => {
      for (const [key, data] of ctx?.prev ?? []) queryClient.setQueryData(key, data);
    },
    onSettled: () => invalidateWatchlistQueries(queryClient),
  });
}

export function useAddWatchlistTicker() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (ticker: string) => api.addWatchlistTicker(ticker),
    onSuccess: () => invalidateWatchlistQueries(queryClient),
  });
}

export function useDeleteWatchlistRow() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => api.deleteWatchlistRow(id),
    onSuccess: () => invalidateWatchlistQueries(queryClient),
  });
}

/** The rates page's series, held across a unit switch, in its own unit. */
export function useHeldMarketSeries(surface: string, unit: DisplayUnit) {
  return useHeldUnitQuery({ queryKey: queryKeys.marketSeries(unit), queryFn: () => api.marketSeries(unit) }, unit, surface);
}

/** The rates page's glances; reads live rates, so the stamp poll refetches it on a move. Held across a unit switch. */
export function useHeldRatesGlance(surface: string, unit: DisplayUnit) {
  return useHeldUnitQuery({ queryKey: queryKeys.ratesGlance(unit), queryFn: () => api.ratesGlance(unit) }, unit, surface);
}

/** The buy / sell rates waiting for review, by year. */
export function useFxBidAskGaps() {
  return useQuery({
    queryKey: queryKeys.fxBidAskGaps(),
    queryFn: () => api.fxBidAskGaps(),
  });
}

export function useMortgageUfReminder(enabled = true) {
  return useQuery({
    queryKey: queryKeys.mortgageUfReminder(),
    queryFn: () => api.mortgageUfReminder(),
    enabled,
    staleTime: 5 * 60_000,
  });
}

export function useMessagesUnreadCount() {
  return useQuery({
    queryKey: queryKeys.messagesUnread(),
    queryFn: () => api.messagesUnreadCount(),
    staleTime: MARKET_TICKER_MS,
    refetchInterval: MARKET_TICKER_MS,
  });
}

/** What needs attention (open conditions, unread findings): the server's two blocks. */
export function useMessagesAttention() {
  return useQuery({
    queryKey: queryKeys.messagesAttention(),
    queryFn: () => api.messagesAttention(),
    // Faster while a fix review is being built, so its link appears (docs/condition-triage-plan.md §4.7).
    refetchInterval: (query) =>
      query.state.data?.open.some((c) => c.finding?.reviews.some((r) => r.status === "building")) ? 10_000 : 30_000,
  });
}

/** One option's fix review (null while none exists); refetched every 10 s while it builds. */
export function useConditionFixReview(findingId: number, option: "a" | "b" | "c", enabled: boolean) {
  return useQuery({
    enabled,
    queryKey: queryKeys.conditionFixReview(findingId, option),
    queryFn: () => api.conditionFixReview(findingId, option),
    refetchInterval: (query) => (query.state.data?.status === "building" ? 10_000 : false),
  });
}

/** The fixes applied on their own in the last 30 days and each kind of fix's place on the ladder. */
export function useConditionAutoFixes() {
  return useQuery({
    queryKey: queryKeys.conditionAutoFixes(),
    queryFn: () => api.conditionAutoFixes(),
    refetchInterval: 30_000,
  });
}

/** Both kinds of message that no queue job caused. */
export function useUnattachedMessages() {
  return useQuery({
    queryKey: queryKeys.messagesUnattached(),
    queryFn: () => api.unattachedMessages(),
    refetchInterval: 30_000,
  });
}

export function useBrokerCatalogIssuers(
  market: import("../types").CatalogMarketFilter,
  buyable: import("../types").CatalogBuyableFilter
) {
  return useQuery({
    queryKey: queryKeys.brokerCatalogIssuers(market, buyable),
    queryFn: () => api.brokerCatalogIssuers(market, buyable),
    placeholderData: keepPreviousData,
  });
}

export function useBrokerFundNames() {
  return useQuery({ queryKey: queryKeys.brokerFundNames(), queryFn: () => api.brokerFundNames() });
}

export function useUsageReport(days: import("../types").UsageReportWindow) {
  return useQuery({
    queryKey: queryKeys.usageReport(days),
    queryFn: () => api.usageReport(days),
    placeholderData: keepPreviousData,
  });
}

export function useUsageEndpointTrend(
  series: (import("../types").UsageEndpointSeries & { key: string }) | null,
  days: import("../types").UsageReportWindow
) {
  return useQuery({
    queryKey: queryKeys.usageEndpointTrend(series?.key ?? "", days),
    queryFn: () => api.usageEndpointTrend(series!, days),
    enabled: series != null,
  });
}

export function useSyncStatus() {
  return useQuery({
    queryKey: queryKeys.syncStatus(),
    queryFn: () => api.syncStatus(),
    refetchInterval: 15_000,
  });
}

/** Polls fast while a run is in flight, so the page sees it finish. */
export function useIngestRunsStatus() {
  return useQuery({
    queryKey: queryKeys.ingestRunsStatus(),
    queryFn: () => api.ingestRunsStatus(),
    refetchInterval: (query) => (query.state.data?.in_flight ? 5_000 : 30_000),
  });
}

/** What the polls run: units with their last run and last success. Refreshed with the runs. */
export function useIngestCatalog() {
  return useQuery({
    queryKey: queryKeys.ingestCatalog(),
    queryFn: () => api.ingestCatalog(),
    refetchInterval: 60_000,
  });
}

/** Run one unit of a poll alone; the queue and the run status refresh. */
export function useStartIngestUnitRunMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (v: { poll: import("../types").IngestPollKind; unit: string }) => api.startIngestUnitRun(v.poll, v.unit),
    onSuccess: () => {
      void invalidateResources(queryClient, [...resources.jobQueue(), ...resources.ingestRuns()]);
    },
  });
}

/** One run laid out as a pipeline (mounted only while its pane is open). A finished run never changes. */
export function useIngestRunPipeline(id: number, status: string) {
  const queryKey = queryKeys.ingestRunPipeline(id, status);
  return useQuery({
    queryKey,
    queryFn: () => api.ingestRunPipeline(id),
    // When the run finishes its in-flight graph stays (dimmed) until the finished one arrives.
    placeholderData: sameEntityPlaceholder(queryKey),
    staleTime: status === "requested" ? 0 : Infinity,
    // A run in flight is asked again while it runs: its planned shape arrives just after it starts
    // (and, next, how far each job got). Never dims: the pane reads `queryShowsLoading`.
    refetchInterval: status === "requested" ? 3_000 : false,
  });
}

export function useStartIngestRunMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (kind: import("../types").IngestRunKind) => api.startIngestRun(kind),
    onSuccess: (data) => {
      queryClient.setQueryData(queryKeys.ingestRunsStatus(), data);
      void invalidateResources(queryClient, resources.jobQueue());
    },
  });
}

/** The job queue; polls fast while anything runs or waits. */
export function useJobQueue() {
  return useQuery({
    queryKey: queryKeys.jobQueue(),
    queryFn: () => api.jobQueue(),
    refetchInterval: (query) => (query.state.data && (query.state.data.running.length || query.state.data.queued.length) ? 5_000 : 30_000),
  });
}

/** The dashboard's activity feed: polled every 5 s while a job runs or waits, else every 30 s, like the queue. */
export function useActivityFeed() {
  return useQuery({
    queryKey: queryKeys.activityFeed(),
    queryFn: () => api.activityFeed(),
    refetchInterval: (query) => (query.state.data && (query.state.data.running || query.state.data.queued) ? 5_000 : 30_000),
  });
}

/**
 * What the phone's top strip reads (`DashboardTopStrip`: the clocks, the activity banner), loaded
 * ahead of it: the demo's About page asks for it while idle, so the strip mounts at the start of
 * the move in with its height known and the dashboard lands where it stays.
 */
export function prefetchDashboardTopStrip(queryClient: QueryClient): void {
  void queryClient.prefetchQuery({ queryKey: queryKeys.dashboardClocks(), queryFn: () => api.dashboardClocks() });
  void queryClient.prefetchQuery({ queryKey: queryKeys.messagesAttention(), queryFn: () => api.messagesAttention() });
  void queryClient.prefetchQuery({ queryKey: queryKeys.activityFeed(), queryFn: () => api.activityFeed() });
}

export function useJobActionMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, action }: { id: number; action: "cancel" | "retry" }) => (action === "cancel" ? api.cancelJob(id) : api.retryJob(id)),
    onSuccess: (data) => {
      queryClient.setQueryData(queryKeys.jobQueue(), data);
      void invalidateResources(queryClient, resources.ingestRuns());
    },
  });
}

export function useImportSyncDocumentCoverage() {
  return useQuery({
    queryKey: queryKeys.importSyncDocumentCoverage(),
    queryFn: () => api.importSyncDocumentCoverage(),
  });
}

/** A workbook's sheets, for the document viewer (mounted only while it shows one). */
export function useImportSyncSheetPreview(sheetHref: string) {
  return useQuery({
    queryKey: queryKeys.importSyncSheetPreview(sheetHref),
    queryFn: () => api.importSyncSheetPreview(sheetHref),
  });
}

export function useGenericUniqueMerchants() {
  return useQuery({
    queryKey: queryKeys.genericUniqueMerchants(),
    queryFn: () => api.genericUniqueMerchants(),
  });
}

export function useCreateGenericUniqueMerchantMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (merchant: string) => api.createGenericUniqueMerchant(merchant),
    onSuccess: () => {
      void invalidateResources(queryClient, resources.genericUniqueMerchants());
    },
  });
}

export function useUpdateGenericUniqueMerchantMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, merchant }: { id: number; merchant: string }) =>
      api.updateGenericUniqueMerchant(id, merchant),
    onSuccess: () => {
      void invalidateResources(queryClient, resources.genericUniqueMerchants());
    },
  });
}

export function useDeleteGenericUniqueMerchantMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => api.deleteGenericUniqueMerchant(id),
    onSuccess: () => {
      void invalidateResources(queryClient, resources.genericUniqueMerchants());
    },
  });
}

export function useSyncForceStaleMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (source: import("../types").SyncSourceId) => api.syncForceStale(source),
    onSuccess: (data) => {
      queryClient.setQueryData(queryKeys.syncStatus(), data);
    },
  });
}

export function useMarkMessagesReadMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => api.markMessagesRead(),
    onSuccess: () => {
      void invalidateResources(queryClient, resources.messageReadState());
    },
  });
}

/** Marks one notification read; a one-shot notice leaves «Needs attention» and the badge drops. */
export function useMarkMessageReadMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => api.markMessageRead(id),
    onSuccess: () => {
      void invalidateResources(queryClient, resources.messageReadState());
    },
  });
}

/** Says which ticker a broker's company name is: its question ends, and the names on file show it. */
export function useBrokerFundNameAnswerMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: api.answerBrokerFundName,
    onSuccess: () => {
      void invalidateResources(queryClient, resources.brokerFundNames());
    },
  });
}

/** A person's answer about two card accounts: one card (they are joined) or two. Every figure of both may change. */
export function useCardSplitAnswerMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ oneCard, ...cards }: CardAccountsJoin & { oneCard: boolean }): Promise<unknown> =>
      oneCard ? api.joinCardAccounts(cards) : api.keepCardsApart(cards),
    onSuccess: () => {
      void invalidateResources(queryClient, resources.everything());
    },
  });
}

/** Says whether a deposit of an APV régimen A is the State's bonus: the deposits, gains and returns of every page that counts it change. */
export function useStateBonusAnswerMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (v: { accountId: number; movementId: number; isBonus: boolean }) => api.answerStateBonus(v.accountId, v.movementId, { is_bonus: v.isBonus }),
    onSuccess: () => {
      void invalidateResources(queryClient, resources.everything());
    },
  });
}

export function useCardUnverifiedStatements(accountId: number) {
  return useQuery({ queryKey: queryKeys.cardUnverifiedStatements(accountId), queryFn: () => api.cardUnverifiedStatements(accountId) });
}

type ShownStatement = Pick<import("../types").CardUnverifiedStatementDto, "account_id" | "statement_id" | "basis">;

/** The owner takes an unverified statement as it was shown; settled either way, a refusal says it changed. */
export function useAcceptStatementMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (s: ShownStatement) => api.acceptStatement(s.account_id, s.statement_id, { basis: s.basis }),
    onSettled: () => {
      void invalidateResources(queryClient, resources.cardUnverifiedStatements());
    },
  });
}

export function useWithdrawStatementAcceptanceMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (s: ShownStatement) => api.withdrawStatementAcceptance(s.account_id, s.statement_id),
    onSettled: () => {
      void invalidateResources(queryClient, resources.cardUnverifiedStatements());
    },
  });
}

/** Resolves an open condition by hand; it leaves «Needs attention» and its job row's count. */
export function useResolveMessageConditionMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (conditionKey: string) => api.resolveMessageCondition({ condition_key: conditionKey }),
    onSuccess: () => {
      void invalidateResources(queryClient, resources.messageReadState());
    },
  });
}

/**
 * A write on an open condition's triage (answers, investigate now, apply, undo, dismiss, disclosure,
 * a kind of fix's mode): the attention list, the auto-fixes and the job rows refetch after it.
 */
function useConditionWriteMutation<V, R>(fn: (v: V) => Promise<R>, invalidateWhen: (v: V) => boolean = () => true) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: fn,
    onSuccess: (_data, variables) => {
      if (invalidateWhen(variables)) void invalidateResources(queryClient, resources.messageReadState());
    },
  });
}

export function useConditionTriageNowMutation() {
  return useConditionWriteMutation((conditionKey: string) => api.conditionTriageNow({ condition_key: conditionKey }));
}

export function useConditionAnswersMutation() {
  return useConditionWriteMutation((body: Parameters<typeof api.conditionAnswers>[0]) => api.conditionAnswers(body));
}

/** A preview (`dry_run`) changes nothing, so it refetches nothing. */
export function useConditionApplyMutation() {
  return useConditionWriteMutation(
    (v: { id: number; option: "a" | "b" | "c"; dry_run: boolean }) =>
      api.conditionFindingApply(v.id, { option: v.option, dry_run: v.dry_run }),
    (v) => !v.dry_run
  );
}

export function useConditionFixReviewBuildMutation() {
  return useConditionWriteMutation((v: { id: number; option: "a" | "b" | "c" }) =>
    api.conditionFixReviewBuild(v.id, v.option)
  );
}

export function useConditionFixReviewAcknowledgeMutation() {
  return useConditionWriteMutation((v: { id: number; option: "a" | "b" | "c" }) =>
    api.conditionFixReviewAcknowledge(v.id, v.option)
  );
}

export function useConditionUndoMutation() {
  return useConditionWriteMutation((id: number) => api.conditionFindingUndo(id));
}

export function useConditionDismissMutation() {
  return useConditionWriteMutation((id: number) => api.conditionFindingDismiss(id));
}

export function useConditionDisclosureMutation() {
  return useConditionWriteMutation((v: { id: number; level: "local" | "real" }) =>
    api.conditionFindingDisclosure(v.id, { level: v.level })
  );
}

export function useConditionFixPatternMutation() {
  return useConditionWriteMutation(
    (v: { pattern: string; body: Parameters<typeof api.conditionFixPatternMode>[1] }) =>
      api.conditionFixPatternMode(v.pattern, v.body)
  );
}

/** The income page payload with its aggregates in `unit`, held across a unit switch, in its own unit. */
export function useHeldIncome(surface: string, unit: DisplayUnit) {
  return useHeldUnitQuery({ queryKey: queryKeys.incomePage(unit), queryFn: () => api.income(unit) }, unit, surface);
}

/** The /flows/deposits page in `unit`, held across a unit switch, in its own unit. */
export function useHeldFlowsDeposits(surface: string, unit: DisplayUnit) {
  return useHeldUnitQuery({ queryKey: queryKeys.flowsDepositsPage(unit), queryFn: () => api.flowsDeposits(unit) }, unit, surface);
}

/** The /flows P/L page in `unit`, held across a unit or Diario window change, in its own unit. */
export function useHeldFlowsPl(surface: string, unit: DisplayUnit, days?: number) {
  return useHeldUnitQuery({ queryKey: queryKeys.flowsPl(unit, days), queryFn: () => api.flowsPl(unit, days) }, unit, surface);
}

/** The deposits reconciliation page in `unit`, held across a unit switch, in its own unit. */
export function useHeldFlowsDepositsReconciliation(surface: string, unit: DisplayUnit) {
  return useHeldUnitQuery(
    { queryKey: queryKeys.flowsDepositsReconciliation(unit), queryFn: () => api.flowsDepositsReconciliation(unit) },
    unit,
    surface
  );
}

/** Every cash deposit that may be part of a withdrawal, read when the person searches further than the page lists. */
export function useCashDepositSearch(withdrawalId: number, unit: DisplayUnit, enabled: boolean) {
  return useQuery({ queryKey: queryKeys.cashDepositSearch(withdrawalId, unit), queryFn: () => api.cashDepositSearch(withdrawalId, unit), enabled });
}

export function useRealEstateExpenses() {
  return useQuery({
    queryKey: queryKeys.flowsRealEstateExpenses(),
    queryFn: () => api.flowsRealEstateExpenses(),
  });
}

export function useRealEstateLinkCandidates(expenseEntryId: number | null, enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.realEstateLinkCandidates(expenseEntryId ?? 0),
    queryFn: () => api.realEstateExpenseLinkCandidates(expenseEntryId!),
    enabled: enabled && expenseEntryId != null && expenseEntryId > 0,
  });
}

export function useRealEstateUnlinkedPurchases(
  params: { q?: string; place?: string; kind?: string; category?: string },
  enabled: boolean
) {
  const normalized: Record<string, string> = {};
  for (const [k, v] of Object.entries(params)) {
    if (v) normalized[k] = v;
  }
  return useQuery({
    queryKey: queryKeys.realEstateUnlinkedPurchases(normalized),
    queryFn: () => api.realEstateUnlinkedPurchases(normalized),
    enabled,
  });
}

/** The places a rent credit can name, and the place each rent line names (the income page's type select). */
export function useIncomeRentPlaces() {
  return useQuery({
    queryKey: queryKeys.incomeRentPlaces(),
    queryFn: () => api.incomeRentPlaces(),
  });
}

export function useRealEstatePropertyAccounts(enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.realEstatePropertyAccounts(),
    queryFn: () => api.realEstatePropertyAccounts(),
    enabled,
  });
}

/**
 * One expense-lines list (a facturación, a list, a big group), each line's `converted` in `unit`, as
 * the list shows it: held across a unit or page change (dimmed, in its own `unit`); a list never
 * shows another list's rows while it loads, and one already cached shows at once.
 */
export function useHeldFlowsExpenseLines(
  surface: string,
  unit: DisplayUnit,
  selector: import("../types").FlowsExpenseLinesSelector | null,
  enabled = true,
  page?: { page: number; pageSize: number }
) {
  return useHeldUnitQuery(
    {
      queryKey: queryKeys.flowsExpenseLines(unit, selector, page),
      queryFn: () => api.flowsExpenseLines(unit, selector!, page),
      enabled: enabled && selector != null,
    },
    unit,
    surface
  );
}

/** The Expenses page's catalogs and summaries (categories, big groups, additional cards), held across a unit switch. */
export function useHeldFlowsExpensesSummary(surface: string, unit: DisplayUnit) {
  return useHeldUnitQuery(
    { queryKey: queryKeys.flowsExpensesSummary(unit), queryFn: () => api.flowsExpensesSummary(unit) },
    unit,
    surface
  );
}

/** The purchases a refund may pay back, fetched while its picker is open; held across a unit switch and a search. */
export function useHeldRefundCandidates(surface: string, unit: DisplayUnit, ref: RefundLineRef, search: string, enabled: boolean) {
  return useHeldUnitQuery(
    {
      queryKey: queryKeys.refundCandidates(unit, ref, search),
      queryFn: () => api.refundCandidates(unit, ref, search),
      enabled,
    },
    unit,
    surface
  );
}

/**
 * The Expenses page by spending day: chart, day strip, the months' calendar days and matrix cells.
 * Held across a unit or any selector change (mode, level, range, groups, pre-tax), in its own unit.
 */
export function useHeldFlowsExpensesSpent(surface: string, params: ExpensesSpentParams, enabled = true) {
  return useHeldUnitQuery(
    { queryKey: queryKeys.flowsExpensesSpent(params), queryFn: () => api.flowsExpensesSpent(params), enabled },
    params.unit,
    surface
  );
}

/**
 * The lines of one month (a day of it, a category) by spending day, grouped by day; held across a
 * unit, month, day or category change, in its own unit.
 */
export function useHeldFlowsExpensesSpentLines(
  surface: string,
  params: ExpensesSpentParams,
  sel: { month: string; day: string | null; category: string | null },
  enabled = true
) {
  return useHeldUnitQuery(
    {
      queryKey: queryKeys.flowsExpensesSpentLines(params, sel.month, sel.day, sel.category),
      queryFn: () => api.flowsExpensesSpentLines(params, sel),
      enabled,
    },
    params.unit,
    surface
  );
}

/**
 * The flows overview (income, expenses, deposits, P/L, net by month, by day when `days` is given,
 * this month / year), as a surface shows it: held across a unit, installment-mode or window change,
 * in its own unit.
 */
export function useHeldFlowsOverview(surface: string, unit: DisplayUnit, installmentMode: "split" | "total", days?: number) {
  const queryKey = queryKeys.flowsOverview(unit, installmentMode, days);
  return useHeldUnitQuery(
    {
      queryKey,
      queryFn: () => api.flowsOverview(unit, installmentMode, days),
      ...DISPLAY_UNIT_QUERY_BEHAVIOR,
    },
    unit,
    surface
  );
}

/**
 * The calendar (`GET /api/calendar`): what is coming up, by date, in the display unit — `months`
 * months from `from` (null = the current month). The page asks its later months as a second
 * window, on a surface of its own, once their rows are scrolled to (`enabled`).
 */
export function useHeldCalendar(surface: string, unit: DisplayUnit, from: string | null, months: number, enabled = true) {
  return useHeldUnitQuery(
    {
      queryKey: queryKeys.calendar(unit, from, months),
      queryFn: () => api.calendar(unit, from, months),
      enabled,
      ...DISPLAY_UNIT_QUERY_BEHAVIOR,
    },
    unit,
    surface
  );
}

export function useCreditCardConfig(accountId: string | undefined, enabled = true) {
  return useQuery({
    queryKey: queryKeys.creditCardConfig(accountId ?? ""),
    queryFn: () => api.creditCardConfig(accountId!),
    enabled: enabled && Boolean(accountId),
  });
}

export function usePatchCreditCardConfigMutation(accountId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: import("../types").CreditCardConfigPatchBody) =>
      api.patchCreditCardConfig(accountId, body),
    onSuccess: async (result) => {
      queryClient.setQueryData(queryKeys.creditCardConfig(accountId), result);
    },
  });
}

export {
  useAssignCcExpenseLineCategory,
  useDeleteCcPurchaseMutation,
  useDeleteCcStatementLineMutation,
  useAnnulCcPurchaseMutation,
  useUndoCcAnnulledPurchaseMutation,
  useSetStatementLineCuotasMutation,
  useUpdateCcPurchaseCuotasMutation,
  useAccountImportMutation,
  usePatchCcExpensePurchaseNoteMutation,
  usePutCcExpensePurchaseBigGroupMutation,
  usePostVendorBranchChoiceMutation,
  useCreateCcExpenseBigGroupMutation,
  useRenameCcExpenseBigGroupMutation,
  useDeleteCcExpenseBigGroupMutation,
  useSaveExpenseLinePiecesMutation,
  useSaveManualExpenseMutation,
  useDeleteManualExpenseMutation,
  useSaveIncomeRegimeMutation,
  useDeleteIncomeRegimeMutation,
  useSimulateIncomeRegimeMutation,
  useLinkRefundMutation,
  useUnlinkRefundMutation,
  useUploadPayslipMutation,
  useConfirmPayslipMutation,
  useDiscardPayslipMutation,
} from "./mutations";

/** The declared income regimes, each with the current month's simulated payslip, and the new-regime prefill. */
export function useIncomeRegimes() {
  return useQuery({ queryKey: queryKeys.incomeRegimes(), queryFn: () => api.incomeRegimes() });
}

/** The payslips handed in, or filed by a source, that nobody has settled. */
export function usePayslipsWaiting(enabled: boolean) {
  return useQuery({ queryKey: queryKeys.payslipsWaiting(), queryFn: () => api.payslipsWaiting(), enabled });
}

function portfolioGroupCcLedgerOptions(slug: string | undefined, unit: DisplayUnit) {
  return {
    queryKey: queryKeys.portfolioGroupCcLedger(slug ?? "", unit),
    queryFn: () => api.portfolioGroupCcLedger(slug!, unit),
    enabled: Boolean(slug),
    ...DISPLAY_UNIT_QUERY_BEHAVIOR,
  };
}

/** A Pasivos group's merged card ledger (`creditCardGroupLedger.ts`), held across a unit switch, in its own unit. */
export function useHeldPortfolioGroupCcLedger(surface: string, slug: string | undefined, unit: DisplayUnit) {
  return useHeldUnitQuery(portfolioGroupCcLedgerOptions(slug, unit), unit, surface);
}

function portfolioGroupCcLanesOptions(slug: string | undefined, unit: DisplayUnit, enabled: boolean) {
  return {
    queryKey: queryKeys.portfolioGroupCcLanes(slug ?? "", unit),
    queryFn: () => api.portfolioGroupCcLanes(slug!, unit),
    enabled: enabled && Boolean(slug),
    ...DISPLAY_UNIT_QUERY_BEHAVIOR,
  };
}

/**
 * The credit-card group page's lanes and «Upcoming payments by month» (`ccGroupLanes.ts`), held
 * across a unit switch: each lane in its card's currency, the sums in the payload's own `unit`.
 */
export function useHeldPortfolioGroupCcLanes(surface: string, slug: string | undefined, unit: DisplayUnit, enabled = true) {
  return useHeldUnitQuery(portfolioGroupCcLanesOptions(slug, unit, enabled), unit, surface);
}

function mortgageGroupGlanceOptions(slug: string | undefined, unit: DisplayUnit) {
  const queryKey = queryKeys.mortgageGroupGlance(slug ?? "", unit);
  return {
    queryKey,
    queryFn: () => api.mortgageGroupGlance(slug!, unit),
    enabled: Boolean(slug),
    ...DISPLAY_UNIT_QUERY_BEHAVIOR,
  };
}

/** The mortgage group page (`mortgageGroupGlance.ts`), held across a unit switch, in its own unit. */
export function useHeldMortgageGroupGlance(surface: string, slug: string | undefined, unit: DisplayUnit) {
  return useHeldUnitQuery(mortgageGroupGlanceOptions(slug, unit), unit, surface);
}

function realEstateGroupGlanceOptions(slug: string | undefined, unit: DisplayUnit) {
  const queryKey = queryKeys.realEstateGroupGlance(slug ?? "", unit);
  return {
    queryKey,
    queryFn: () => api.realEstateGroupGlance(slug!, unit),
    enabled: Boolean(slug),
    ...DISPLAY_UNIT_QUERY_BEHAVIOR,
  };
}

/** The real-estate group page (`realEstateGroupGlance.ts`), held across a unit switch, in its own unit. */
export function useHeldRealEstateGroupGlance(surface: string, slug: string | undefined, unit: DisplayUnit) {
  return useHeldUnitQuery(realEstateGroupGlanceOptions(slug, unit), unit, surface);
}

function liabilitiesGlanceOptions(slug: string | undefined, unit: DisplayUnit) {
  const queryKey = queryKeys.liabilitiesGlance(slug ?? "", unit);
  return {
    queryKey,
    queryFn: () => api.liabilitiesGlance(slug!, unit),
    enabled: Boolean(slug),
    ...DISPLAY_UNIT_QUERY_BEHAVIOR,
  };
}

/** The Liabilities page's head and upcoming payments (`liabilitiesGlance.ts`), held across a unit switch. */
export function useHeldLiabilitiesGlance(surface: string, slug: string | undefined, unit: DisplayUnit) {
  return useHeldUnitQuery(liabilitiesGlanceOptions(slug, unit), unit, surface);
}

function accountDetailBundleOptions(id: string | undefined, unit: DisplayUnit, chartGranularity: "monthly" | "daily") {
  const queryKey = queryKeys.accountDetail(id ?? "", unit, chartGranularity);
  return {
    queryKey,
    queryFn: () => api.accountDetailBundle(id!, unit, { granularity: chartGranularity }),
    enabled: Boolean(id),
    ...DISPLAY_UNIT_QUERY_BEHAVIOR,
  };
}

/** An account page's bundle as the page shows it: held across a unit switch, in its own unit. */
export function useHeldAccountDetailBundle(surface: string, id: string | undefined, unit: DisplayUnit, chartGranularity: "monthly" | "daily") {
  return useHeldUnitQuery(accountDetailBundleOptions(id, unit, chartGranularity), unit, surface);
}

export type FlowsQueryFilters = {
  page: number;
  pageSize: number;
  year?: string;
  type?: string;
  account_id?: number;
  bucket?: string;
  q?: string;
  personal_only?: boolean;
  date_from?: string;
  date_to?: string;
  amount_min?: number;
  amount_max?: number;
  amount_exact?: number;
  /** Currency the amount filters compare against (server default: clp). */
  amount_currency?: string;
  /** Group flows only: leave out the checking movements the Expenses page counts as spending. */
  exclude_spending?: boolean;
};

function serializeFlowFilters(f: FlowsQueryFilters): string {
  return JSON.stringify({
    p: f.page,
    ps: f.pageSize,
    y: f.year ?? "",
    t: f.type ?? "",
    a: f.account_id ?? "",
    b: f.bucket ?? "",
    q: f.q ?? "",
    po: f.personal_only ?? false,
    df: f.date_from ?? "",
    dt: f.date_to ?? "",
    mn: f.amount_min ?? "",
    mx: f.amount_max ?? "",
    ex: f.amount_exact ?? "",
    ac: f.amount_currency ?? "",
    xs: f.exclude_spending ?? false,
  });
}

export function useGroupFlows(slug: string, filters: FlowsQueryFilters, enabled = true) {
  const filtersKey = useMemo(() => serializeFlowFilters(filters), [filters]);
  return useQuery({
    queryKey: queryKeys.groupFlows(slug, filtersKey),
    queryFn: () =>
      api.groupFlows(slug, {
        page: filters.page,
        pageSize: filters.pageSize,
        year: filters.year,
        type: filters.type,
        account_id: filters.account_id,
        bucket: filters.bucket,
        q: filters.q,
        date_from: filters.date_from,
        date_to: filters.date_to,
        amount_min: filters.amount_min,
        amount_max: filters.amount_max,
        amount_exact: filters.amount_exact,
        amount_currency: filters.amount_currency,
        exclude_spending: filters.exclude_spending,
      }),
    enabled: enabled && Boolean(slug),
    ...DISPLAY_UNIT_QUERY_BEHAVIOR,
    placeholderData: sameEntityPlaceholder(queryKeys.groupFlows(slug, filtersKey)),
  });
}

function fetchAccountFlows(id: string, filters: FlowsQueryFilters) {
  return api.accountFlows(id, {
    page: filters.page,
    pageSize: filters.pageSize,
    year: filters.year,
    type: filters.type,
    q: filters.q,
    personal_only: filters.personal_only,
    date_from: filters.date_from,
    date_to: filters.date_to,
    amount_min: filters.amount_min,
    amount_max: filters.amount_max,
    amount_exact: filters.amount_exact,
    amount_currency: filters.amount_currency,
  });
}

/**
 * One account's flows rows. The page's panel holds the previous page / filter's rows while
 * the next load (a filter change on one list). The cartola month modal holds nothing: a
 * month is its own list, and a month not in the cache yet shows its empty frame, never
 * another month's rows (a month already loaded comes straight from the cache).
 */
export function useAccountFlows(
  id: string | undefined,
  filters: FlowsQueryFilters,
  enabled = true,
  scope: AccountFlowsScope = "panel"
) {
  const filtersKey = useMemo(() => serializeFlowFilters(filters), [filters]);
  const queryKey = queryKeys.accountFlows(id ?? "", scope, filtersKey);
  return useQuery({
    queryKey,
    queryFn: () => fetchAccountFlows(id!, filters),
    enabled: enabled && Boolean(id),
    ...DISPLAY_UNIT_QUERY_BEHAVIOR,
    placeholderData: scope === "panel" ? sameEntityPlaceholder(queryKey) : undefined,
  });
}

export type CheckingStatementFilters = {
  kind?: import("../types").CheckingStatementKindFilter;
  q?: string;
  hideOwn?: boolean;
};

/** A checking page's statement, newest months first; `fetchNextPage` reads the next older months. */
export function useCheckingStatement(accountId: number, filters: CheckingStatementFilters, enabled = true) {
  const filtersKey = JSON.stringify([filters.kind ?? "", filters.q ?? "", filters.hideOwn === true]);
  const queryKey = queryKeys.checkingStatement(String(accountId), filtersKey);
  return useInfiniteQuery({
    queryKey,
    queryFn: ({ pageParam }) => api.checkingStatement(accountId, { ...filters, before: pageParam ?? undefined }),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.next_before,
    enabled: enabled && accountId > 0,
    staleTime: DISPLAY_UNIT_STALE_MS,
    placeholderData: sameEntityPlaceholder(queryKey),
  });
}

export function useMovementMirrorCandidates() {
  return useQuery({
    queryKey: queryKeys.movementMirrorCandidates(),
    queryFn: () => api.movementMirrorCandidates(),
  });
}


/** The projections in `unit` for these assumptions, held across a unit or assumptions change, in its own unit. */
export function useHeldProjections(
  surface: string,
  unit: DisplayUnit,
  overrides: import("../projectionsOverrides").ProjectionOverrides
) {
  const overridesKey = useMemo(() => JSON.stringify(overrides), [overrides]);
  return useHeldUnitQuery(
    { queryKey: queryKeys.projections(unit, overridesKey), queryFn: () => api.projections(unit, overrides) },
    unit,
    surface
  );
}

export function useTaxReturn(taxYear: number | null) {
  return useQuery({
    queryKey: queryKeys.taxReturn(taxYear),
    queryFn: () => api.taxReturn(taxYear),
    placeholderData: (prev) => prev,
  });
}

/** The tax page's year picker and return switch: apart from any year's return, so a failing one leaves them. */
export function useTaxReturnYears() {
  return useQuery({ queryKey: queryKeys.taxReturnYears(), queryFn: () => api.taxReturnYears() });
}

/** The declared tax residency periods (Settings panel). */
export function useTaxResidency() {
  return useQuery({ queryKey: queryKeys.taxResidency(), queryFn: () => api.taxResidency() });
}

/** The 1040 of a US tax year; idle while `taxYear` is null (the año tributario has no US return). */
export function useUsTaxReturn(taxYear: number | null) {
  return useQuery({
    queryKey: queryKeys.usTaxReturn(taxYear),
    queryFn: () => api.usTaxReturn(taxYear!),
    enabled: taxYear != null,
    placeholderData: (prev) => prev,
  });
}

/** The US estate-tax exposure meter (tax page), apart from either return so neither waits on it. */
export function useUsEstateExposure() {
  return useQuery({ queryKey: queryKeys.usEstateExposure(), queryFn: () => api.usEstateExposure() });
}

export function useDj1929(taxYear: number) {
  return useQuery({ queryKey: queryKeys.dj1929(taxYear), queryFn: () => api.dj1929(taxYear) });
}

export function useBenchmarks() {
  return useQuery({
    queryKey: queryKeys.benchmarks(),
    queryFn: () => api.benchmarks(),
    staleTime: Infinity,
  });
}

type PrepaymentsScope = { accountId: number } | { portfolioGroup: string };

function deptoPrepaymentsOptions(scope: PrepaymentsScope, benchmark: string, unit: DisplayUnit, enabled: boolean) {
  return {
    queryKey:
      "accountId" in scope
        ? queryKeys.deptoPrepayments(scope.accountId, benchmark, unit)
        : queryKeys.mortgageGroupPrepayments(scope.portfolioGroup, benchmark, unit),
    queryFn: () =>
      "accountId" in scope
        ? api.deptoPrepayments(scope.accountId, benchmark, unit)
        : api.mortgageGroupPrepayments(scope.portfolioGroup, benchmark, unit),
    enabled,
    staleTime: DISPLAY_UNIT_STALE_MS,
    refetchInterval: DISPLAY_UNIT_STALE_MS,
  };
}

/**
 * A mortgage payments list's prepaid-vs-invested column for `benchmark`: one loan's, or the
 * mortgage group's merged list. Held across a unit switch, in its own unit.
 */
export function useHeldDeptoPrepayments(
  surface: string,
  scope: PrepaymentsScope,
  benchmark: string,
  unit: DisplayUnit,
  enabled: boolean
) {
  return useHeldUnitQuery(deptoPrepaymentsOptions(scope, benchmark, unit, enabled), unit, surface);
}

function benchmarkComparisonOptions(scope: PrepaymentsScope, benchmark: string, unit: DisplayUnit, enabled: boolean) {
  const scopeKey = "accountId" in scope ? `a:${scope.accountId}` : `g:${scope.portfolioGroup}`;
  return {
    queryKey: queryKeys.benchmarkComparison(scopeKey, benchmark, unit),
    queryFn: () => api.benchmarkComparison(scope, benchmark, unit),
    enabled,
    staleTime: DISPLAY_UNIT_STALE_MS,
    refetchInterval: DISPLAY_UNIT_STALE_MS,
  };
}

/**
 * The Rentabilidad comparison row for an account or a group page, requested in the unit of the
 * list it sits beside (`unit`) and held across a change of it, in its own unit. While the list
 * shows another unit than the display unit (a switch in flight), the display unit's comparison is
 * fetched too (`warmUnit`), so it is in when the list flips.
 */
export function useHeldBenchmarkComparison(
  surface: string,
  scope: PrepaymentsScope,
  benchmark: string,
  unit: DisplayUnit,
  warmUnit: DisplayUnit,
  enabled: boolean
) {
  const queryClient = useQueryClient();
  const scopeKey = "accountId" in scope ? `a:${scope.accountId}` : `g:${scope.portfolioGroup}`;
  useEffect(() => {
    if (!enabled || warmUnit === unit) return;
    // Fetched afresh: a cached copy may be older than the comparison on screen (`heldUnitPayload.ts`).
    void queryClient.prefetchQuery({ ...benchmarkComparisonOptions(scope, benchmark, warmUnit, true), staleTime: 0 });
    // `scopeKey` stands for `scope`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queryClient, scopeKey, benchmark, unit, warmUnit, enabled]);
  return useHeldUnitQuery(benchmarkComparisonOptions(scope, benchmark, unit, enabled), unit, surface);
}

/** The wealth percentile page in `unit`, held across a unit switch, in its own unit. */
export function useHeldWealthPercentile(surface: string, unit: DisplayUnit) {
  return useHeldUnitQuery(
    { queryKey: queryKeys.wealthPercentile(unit), queryFn: () => api.wealthPercentile(unit) },
    unit,
    surface
  );
}
