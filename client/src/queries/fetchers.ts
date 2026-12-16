import type { QueryClient } from "@tanstack/react-query";
import { api } from "../api";
import type {
  AccountListRow,
  UpcomingPaymentsDto,
  LatestMovementsResponse,
  DashboardNavContextResponse,
  DashboardResponse,
  GroupMonthlyPerformanceResponse,
  InversionesPerfMonthlyResponse,
  ValuationTimeseriesResponse,
} from "../types";
import { queryKeys, type DisplayUnit } from "./keys";

const ACCOUNTS_BY_GROUP_STALE_MS = 5 * 60_000;

export type DashboardBundle = {
  dash: DashboardResponse;
  ts: ValuationTimeseriesResponse;
  /** The P/L + deposits combo; null on a placeholder bundle without perf sections. */
  inversionesPerf: InversionesPerfMonthlyResponse | null;
  /** Null only on a placeholder bundle: unknown until the server answers (pesos in both units). */
  upcomingPayments: UpcomingPaymentsDto | null;
  /** «Últimos movimientos» (the whole window the tile scrolls through); null only on a placeholder bundle. */
  latestMovements: LatestMovementsResponse | null;
};

export async function fetchDashboardBundle(unit: DisplayUnit): Promise<DashboardBundle> {
  const bundle = await api.dashboardPageBundle(unit);
  return {
    dash: bundle.dash,
    ts: bundle.ts,
    inversionesPerf: bundle.inversionesPerf,
    upcomingPayments: bundle.upcoming_payments,
    latestMovements: bundle.latest_movements,
  };
}

export type PortfolioGroupBundle = {
  accounts: AccountListRow[];
  ts: ValuationTimeseriesResponse;
  /** Null only on a placeholder bundle (`groupPageChartPlaceholders`); a failed fetch fails the bundle. */
  groupPerf: GroupMonthlyPerformanceResponse | null;
};

export type DashboardNavContext = {
  /** Set on a fetched context (the strip helpers also take shapes built from the bundle). */
  schema_version?: DashboardNavContextResponse["schema_version"];
  /** The display unit of every money field (a context held across a switch keeps its own). */
  unit: DashboardNavContextResponse["unit"];
  accounts: DashboardResponse["accounts"];
  liabilities_breakdown: DashboardResponse["liabilities_breakdown"];
  dashboard_layout?: DashboardResponse["dashboard_layout"];
  nw_bucket_totals: DashboardNavContextResponse["nw_bucket_totals"];
  card_metrics_by_slug: DashboardResponse["card_metrics_by_slug"];
  value_map?: DashboardResponse["value_map"];
  value_map_color_bounds?: DashboardResponse["value_map_color_bounds"];
  /** A basket group's glance (non-null only when `root` is a basket, `NavTreeNodeDto.basket`). */
  basket_glance?: DashboardNavContextResponse["basket_glance"];
  /** An investment group's glance (non-null only when `root` has `NavTreeNodeDto.investment_glance`). */
  group_glance?: DashboardNavContextResponse["group_glance"];
};

export async function fetchDashboardNavSnapshot(
  unit: DisplayUnit
): Promise<import("../types").DashboardNavSnapshotResponse> {
  return api.dashboardNavSnapshot(unit);
}

export async function fetchDashboardNavContext(unit: DisplayUnit, root: string): Promise<DashboardNavContext> {
  const nav = await api.dashboardNavContext(unit, root);
  return {
    schema_version: nav.schema_version,
    unit: nav.unit,
    accounts: nav.accounts,
    liabilities_breakdown: nav.liabilities_breakdown,
    dashboard_layout: nav.dashboard_layout,
    nw_bucket_totals: nav.nw_bucket_totals,
    card_metrics_by_slug: nav.card_metrics_by_slug,
    value_map: nav.value_map,
    value_map_color_bounds: nav.value_map_color_bounds,
    basket_glance: nav.basket_glance,
    group_glance: nav.group_glance,
  };
}

/**
 * Strip `dash` for the nav cards. Every figure on a card is the server's (`card_metrics_by_slug`,
 * the account rows); nothing is summed here.
 */
export function dashPickForNavStrip(
  ctx: Omit<DashboardNavContext, "unit" | "liabilities_breakdown" | "nw_bucket_totals"> & {
    nw_bucket_totals?: DashboardNavContext["nw_bucket_totals"];
    liabilities_breakdown?: DashboardResponse["liabilities_breakdown"];
  }
): Pick<DashboardResponse, "accounts" | "liabilities_breakdown" | "dashboard_layout" | "card_metrics_by_slug"> {
  return {
    accounts: ctx.accounts,
    liabilities_breakdown: ctx.liabilities_breakdown,
    dashboard_layout: ctx.dashboard_layout,
    card_metrics_by_slug: ctx.card_metrics_by_slug,
  };
}

export async function fetchAccountsByPortfolioGroup(
  portfolioGroup: string,
  unit: DisplayUnit
): Promise<AccountListRow[]> {
  const res = await api.accountsByPortfolioGroup(portfolioGroup, unit);
  return res.accounts;
}

async function accountsForPortfolioGroup(
  queryClient: QueryClient,
  portfolioGroup: string,
  unit: DisplayUnit
): Promise<AccountListRow[]> {
  return queryClient.fetchQuery({
    queryKey: queryKeys.accountsByPortfolioGroup(portfolioGroup, unit),
    queryFn: () => fetchAccountsByPortfolioGroup(portfolioGroup, unit),
    staleTime: ACCOUNTS_BY_GROUP_STALE_MS,
  });
}

export async function fetchPortfolioGroupBundle(
  opts: {
    portfolio_group: string;
    unit: DisplayUnit;
  },
  queryClient: QueryClient
): Promise<PortfolioGroupBundle> {
  const slug = opts.portfolio_group;
  const [accounts, series, perfResult] = await Promise.all([
    accountsForPortfolioGroup(queryClient, slug, opts.unit),
    api.valuationTimeseries(opts.unit, { portfolio_group: slug }),
    api.groupMonthlyPerformance(slug, opts.unit),
  ]);
  return { accounts, ts: series, groupPerf: perfResult };
}

