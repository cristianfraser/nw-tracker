import { DTO_SCHEMA_VERSIONS } from "nw-tracker-contracts/dto/schemaVersions";
import type { DashboardBundle } from "../queries/fetchers";
import type { DisplayUnit } from "../queries/keys";
import { DASHBOARD_NET_WORTH_BUCKET_SLUGS } from "../portfolioDashboardBuckets";
import type {
  DashboardAccountRow,
  DashboardChartShape,
  DashboardChartShapeLine,
  DashboardResponse,
  InversionesPerfMonthlyResponse,
  NavCardMetricsDto,
  NavCardPeriodMetricsDto,
  NavTreeNodeDto,
  SidebarNavResponse,
  ValuationTimeseriesResponse,
} from "../types";
import { monthEndYmdsForSkeleton } from "./placeholderMonthRows";
import { collectNavAccountLeaves, syntheticDashboardRow } from "./groupPageShellFromNav";

const OVERVIEW_LINE_SPECS: DashboardChartShapeLine[] = [
  { dataKey: "real_estate", name: "Inmuebles", name_i18n_key: "dashboard.buckets.real_estate", valueSeriesType: "data" },
  { dataKey: "retirement", name: "Retiro", name_i18n_key: "dashboard.cards.retirement", valueSeriesType: "data" },
  { dataKey: "brokerage", name: "Brokerage", name_i18n_key: "dashboard.cards.brokerage", valueSeriesType: "data" },
  { dataKey: "invested", name: "Invested", name_i18n_key: "charts.overview.invested", valueSeriesType: "reference" },
  { dataKey: "cash", name: "Cash savings", name_i18n_key: "dashboard.buckets.cash_eqs", valueSeriesType: "data" },
  { dataKey: "liabilities", name: "Pasivos", name_i18n_key: "dashboard.cards.liabilities", valueSeriesType: "data" },
  { dataKey: "total_nw", name: "Patrimonio neto", name_i18n_key: "dashboard.cards.netWorth", valueSeriesType: "data" },
  // The server's USD milestone lines (same keys and labels as `usdMilestoneReferenceLines`).
  ...(["50", "100", "250", "300", "500"] as const).map((k) => ({
    dataKey: `usd_${k}k`,
    name: `US$${k}000`,
    valueSeriesType: "reference" as const,
    level_currency: "usd" as const,
    level_amount: Number(k) * 1000,
  })),
];

function zeroPointsForKeys(
  keys: string[],
  monthEnds: string[]
): Record<string, string | number | null>[] {
  return monthEnds.map((as_of_date) => {
    const row: Record<string, string | number | null> = { as_of_date };
    for (const k of keys) row[k] = 0;
    return row;
  });
}

/** Zero P/L + deposits combo so the perf section mounts before the bundle resolves. */
function zeroInversionesPerf(unit: DisplayUnit, monthEnds: string[]): InversionesPerfMonthlyResponse {
  return {
    unit,
    points: monthEnds.map((as_of_date) => ({
      as_of_date,
      delta_retirement: 0,
      delta_brokerage: 0,
      delta_combined: 0,
      ytd_combined: 0,
      accumulated_earnings: 0,
      // No return is known while loading: a gap, not a zero.
      pct_retirement: null,
      pct_brokerage: null,
      pct_combined: null,
      ytd_pct: null,
      accumulated_pct: null,
    })),
    yearly_pct: [],
  };
}

/** Flat-zero overview block for the home dashboard chart while the bundle loads. */
export function buildPlaceholderDashboardTimeseries(
  unit: DisplayUnit,
  shape?: DashboardChartShape
): ValuationTimeseriesResponse {
  const monthEnds = monthEndYmdsForSkeleton(shape?.first_month);
  const overviewLines = shape?.overview_lines?.length ? shape.overview_lines : OVERVIEW_LINE_SPECS;
  return {
    unit,
    overview: {
      lines: overviewLines,
      points: zeroPointsForKeys(overviewLines.map((l) => l.dataKey), monthEnds),
    },
  };
}

/** Minimal dash payload so the allocation chart and card strip can mount at zero. */
export function buildPlaceholderDashboardDash(unit: DisplayUnit): DashboardResponse {
  const zeroBucketCloses = () => ({
    net_worth: 0,
    buckets: Object.fromEntries(DASHBOARD_NET_WORTH_BUCKET_SLUGS.map((slug) => [slug, 0])),
  });
  return {
    schema_version: DTO_SCHEMA_VERSIONS.nav_strip,
    unit,
    // Empty map: the strip never mounts from this dash (a cold strip mounts from
    // `buildPlaceholderNavStripDash`); charts/allocation ignore it.
    card_metrics_by_slug: {},
    totals: {
      ...zeroBucketCloses(),
      deposits: 0,
      liabilities: 0,
      prior_closes: {
        month_end: "",
        year_end: "",
        month: zeroBucketCloses(),
        year: zeroBucketCloses(),
      },
    },
    allocation: DASHBOARD_NET_WORTH_BUCKET_SLUGS.map((group_slug) => ({
      group_slug,
      group_label: group_slug,
      value: 1,
    })),
    accounts: [],
  };
}

/** The card strip's slice of the dashboard payload (`GroupInfoPortfolioStrip.dash`). */
export type NavStripDash = Pick<
  DashboardResponse,
  "accounts" | "liabilities_breakdown" | "dashboard_layout" | "card_metrics_by_slug"
> & {
  /**
   * The home strip's frame before its bundle (`buildPendingDashboardStripDash`): account rows made
   * from the nav tree, so each card draws its loaded number of breakdown lines, blank.
   */
  pending?: boolean;
};

function zeroNavCardPeriodMetrics(): NavCardPeriodMetricsDto {
  return { deposits: 0, delta_total: 0, deposits_period: 0, delta_period: 0 };
}

export function zeroNavCardMetrics(): NavCardMetricsDto {
  const variant = () => ({
    day: zeroNavCardPeriodMetrics(),
    month: zeroNavCardPeriodMetrics(),
    year: zeroNavCardPeriodMetrics(),
  });
  const noPct = () => ({ value: null });
  return {
    value: { child: 0, parent: 0, members: 0, fx_missing: false, sync_stale: false },
    child: variant(),
    parent: variant(),
    row_pct: { day: noPct(), month: noPct(), year: noPct(), total: noPct() },
    parent_pct: { day: noPct(), month: noPct(), year: noPct(), total: noPct() },
  };
}

/**
 * The card strip before any nav snapshot or nav-context exists (cold cache): built from the
 * sidebar nav alone. Every group node a strip can draw — the net-worth tree and every main root,
 * Pasivos included (the cash page hosts its credit-card cards) — gets a zero card-metrics entry,
 * which is what `requireNavCardMetrics` asks for; there are no account rows.
 * The strip mounts in its placeholder phase and spins once to the real values.
 */
export function buildPlaceholderNavStripDash(nav: SidebarNavResponse): NavStripDash {
  const card_metrics_by_slug: Record<string, NavCardMetricsDto> = {};
  const visit = (n: NavTreeNodeDto) => {
    if (n.account_id == null && n.expense_account_id == null && !card_metrics_by_slug[n.slug]) {
      card_metrics_by_slug[n.slug] = zeroNavCardMetrics();
    }
    for (const c of n.children) visit(c);
  };
  for (const root of [nav.net_worth, ...nav.main]) {
    if (root) visit(root);
  }
  return {
    accounts: [],
    liabilities_breakdown: { mortgage: 0, credit_card: 0 },
    card_metrics_by_slug,
  };
}

export function buildPlaceholderDashboardBundle(
  unit: DisplayUnit,
  shape?: DashboardChartShape
): DashboardBundle {
  const monthEnds = monthEndYmdsForSkeleton(shape?.first_month);
  const includePerf = shape?.has_perf_sections ?? false;
  return {
    dash: buildPlaceholderDashboardDash(unit),
    ts: buildPlaceholderDashboardTimeseries(unit, shape),
    inversionesPerf: includePerf ? zeroInversionesPerf(unit, monthEnds) : null,
    upcomingPayments: null,
  };
}

/** Exact chart skeleton extracted from a loaded bundle (written back into the nav-snapshot cache). */
export function chartShapeFromLoadedDashboardBundle(
  bundle: DashboardBundle
): DashboardChartShape | undefined {
  const overview = bundle.ts?.overview;
  if (!overview?.points.length) return undefined;
  const firstDate = overview.points[0]?.as_of_date;
  return {
    first_month: typeof firstDate === "string" ? firstDate : null,
    overview_lines: overview.lines,
    has_perf_sections: Boolean(bundle.inversionesPerf?.points.length),
  };
}

/**
 * The home strip before its bundle: the zero strip of `buildPlaceholderNavStripDash` plus a
 * dashboard row for every account leaf of the nav tree (the net-worth tree and every main root,
 * where the properties' loans sit), so the cards' breakdowns list the lines the loaded strip
 * lists — the tree holds exactly the accounts that hold something today, a property names its
 * loan (`loan_account_id`) and an account leaf its «out of totals» flag — and draw them blank
 * (`pending`). The cards keep their loaded height; only a nav account at a balance of exactly
 * zero (listed by the tree, left out by the loaded card) differs.
 */
export function buildPendingDashboardStripDash(nav: SidebarNavResponse): NavStripDash {
  const rows = new Map<number, DashboardAccountRow>();
  for (const root of [nav.net_worth, ...nav.main]) {
    if (!root) continue;
    for (const leaf of collectNavAccountLeaves(root)) {
      const id = leaf.node.account_id!;
      if (!rows.has(id)) rows.set(id, syntheticDashboardRow(leaf));
    }
  }
  return { ...buildPlaceholderNavStripDash(nav), accounts: [...rows.values()], pending: true };
}
