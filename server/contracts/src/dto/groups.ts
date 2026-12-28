import type { FlowTypeName } from "./flowTypeNames.js";
import type { DTO_SCHEMA_VERSIONS } from "./schemaVersions.js";
import type {
  AccountMonthlyPerformanceRow,
  PositionGlanceDto,
  PositionGlancePeriodDto,
  PositionGlancePricingDto,
  PositionGlanceSparkRange,
} from "./accounts.js";
import type { PeriodReturnsPayload } from "./performance.js";
import type { FxCoverage, DisplayUnitCode, UnitsKind } from "./core.js";
import type { LatestMovementsResponse, Money, ShownName, ShownNameDetail } from "./flows.js";
import type { UpcomingPaymentsDto } from "./creditCard.js";
import type {
  DashboardAccountRow,
  DashboardNwBucketTotals,
  DashboardResponse,
  ValuationTimeseriesResponse,
  ValueSeriesType,
} from "./dashboard.js";
import type { OffHoursPriceFlags } from "./market.js";

/** `GET /api/groups/:slug/performance-monthly` — derived, not stored. */
export interface GroupMonthlyPerformanceBarAccount {
  account_id: number;
  name: string;
  /** i18n key for server-grouped bucket bars; client resolves at render (falls back to `name`). */
  name_i18n_key?: string | null;
  /** Params of `name_i18n_key` (the «Others (n)» band's `count`). */
  name_i18n_params?: Record<string, string>;
  bar_data_key: string;
  color_rgb?: string;
  /** The «Others» band only: the folded bands' names, heaviest first. */
  member_names?: string[];
}

export interface GroupMonthlyPerformanceGroupedBars {
  bar_accounts: GroupMonthlyPerformanceBarAccount[];
  points: Record<string, string | number | null>[];
}

export interface GroupMonthlyPerformanceResponse {
  unit: DisplayUnitCode;
  group_slug: string;
  bar_accounts: GroupMonthlyPerformanceBarAccount[];
  points: Record<string, string | number | null>[];
  /** Server-side "Agrupado" bucket bars (built from unclipped per-account P/L). */
  nav_grouped_bars?: {
    grouped?: GroupMonthlyPerformanceGroupedBars;
    ungrouped?: GroupMonthlyPerformanceGroupedBars;
  };
  liab_grouped_bars?: GroupMonthlyPerformanceGroupedBars;
}

export interface DashboardChartShapeLine {
  dataKey: string;
  name: string;
  /** See `TimeseriesBlock.lines[].name_i18n_key`. */
  name_i18n_key?: string;
  valueSeriesType: ValueSeriesType;
  account_id?: number;
  color_rgb?: string;
  /** See `TimeseriesBlock.lines[].level_currency`. */
  level_currency?: DisplayUnitCode;
  /** See `TimeseriesBlock.lines[].level_amount`. */
  level_amount?: number;
  /** See `TimeseriesBlock.lines[].custom`. */
  custom?: boolean;
  reference_id?: number;
}

/**
 * Dashboard chart skeleton — line specs, x-axis start, and which optional sections exist —
 * so every chart/section mounts empty (correct shape) before the page bundle resolves.
 */
export interface DashboardChartShape {
  /** Earliest valuation date; chart x-axes start on its month. Null on an empty DB. */
  first_month: string | null;
  overview_lines: DashboardChartShapeLine[];
  has_perf_sections: boolean;
}

/** `GET /api/dashboard/nav-snapshot` — card strip shape (no valuation TS). */
export interface DashboardNavSnapshotResponse {
  /** `DTO_SCHEMA_VERSIONS.nav_strip`: the client stores this payload under that version. */
  schema_version: (typeof DTO_SCHEMA_VERSIONS)["nav_strip"];
  /** The display unit of every money field of the payload. */
  unit: DisplayUnitCode;
  accounts: DashboardAccountRow[];
  liabilities_breakdown: DashboardResponse["liabilities_breakdown"];
  dashboard_layout?: DashboardResponse["dashboard_layout"];
  nw_bucket_totals: DashboardNwBucketTotals;
  card_metrics_by_slug: DashboardResponse["card_metrics_by_slug"];
  value_map?: DashboardResponse["value_map"];
  value_map_color_bounds?: DashboardResponse["value_map_color_bounds"];
  chart_shape?: DashboardChartShape;
}

/**
 * Nav snapshot as read from a persisted cache: entries written by older app versions may
 * predate `liabilities_breakdown` / `nw_bucket_totals` (placeholder paths guard for this).
 */
export type CachedDashboardNavSnapshot = Omit<
  DashboardNavSnapshotResponse,
  "liabilities_breakdown" | "nw_bucket_totals"
> &
  Partial<Pick<DashboardNavSnapshotResponse, "liabilities_breakdown" | "nw_bucket_totals">>;

/** `GET /api/dashboard/nav-context` — nav strip + overview in one response. */
export interface DashboardNavContextResponse {
  /** `DTO_SCHEMA_VERSIONS.nav_strip`: the client stores this payload under that version. */
  schema_version: (typeof DTO_SCHEMA_VERSIONS)["nav_strip"];
  /** The display unit of every money field of the payload. */
  unit: DisplayUnitCode;
  accounts: DashboardAccountRow[];
  liabilities_breakdown: DashboardResponse["liabilities_breakdown"];
  dashboard_layout?: DashboardResponse["dashboard_layout"];
  /** Live NW bucket totals + prior closes (same as page-bundle `dash.totals` buckets). */
  nw_bucket_totals: DashboardNwBucketTotals;
  card_metrics_by_slug: DashboardResponse["card_metrics_by_slug"];
  value_map?: DashboardResponse["value_map"];
  value_map_color_bounds?: DashboardResponse["value_map_color_bounds"];
  /**
   * The basket page's «at a glance» block when the page's node (`root`) is a group declared a
   * basket (`portfolio_groups.basket`, `NavTreeNodeDto.basket`); null for every other root.
   * Built with this payload (`basketGlance.ts`), so it shares its cache entry and lifetime.
   */
  basket_glance?: BasketGlanceDto | null;
  /**
   * The group page's «at a glance» block when the page's node (`root`) has
   * `NavTreeNodeDto.investment_glance` (a group at or under «Inversiones», not a basket) or
   * `NavTreeNodeDto.cash_glance` (a group of the cash bucket); null for every other root. Built
   * with this payload (`groupGlance.ts`), so it shares its cache entry.
   */
  group_glance?: GroupGlanceDto | null;
}

/** The i18n key of the «Others (n)» fold's label (takes `count`), named by the glance row and the pending row. */
export const GLANCE_OTHERS_LABEL_KEY = "groupPage.accountsTable.others";

/**
 * One row of an investment group page's children table (`docs/history/investment-group-pages-plan.md`).
 * Every money figure is in the display unit, from the card metrics (a group) or the dashboard
 * row (an account), so the table equals the cards and «Detalle».
 */
export interface GroupGlanceUnitPriceDto {
  native: Money | null;
  in_unit: Money;
}

export interface GroupGlanceRowDto extends OffHoursPriceFlags {
  /**
   * "group" = a child nav group (or the page's own group for the total row), "account" = a direct
   * account, "linked_cards" = what the linked credit cards owe, as the negative amount a cash
   * group's total nets (a cash glance only; `slug` and `route_path` are the cards' group's),
   * "liquidated" = the liquidated rows of one row list (the page's, or a child group's members:
   * the ones holding nothing today that once held money) folded into one row after the held ones,
   * when there are two or more beside a held row (an investment glance only): `members` are the
   * folded rows, `slug` the group the list belongs to, `label` empty —
   * `label_i18n_key` takes `count` = `members.length` — and `route_path` empty (no page of its own).
   * Its lifetime P/L and aportes are its rows' sums, its %s and performance line one daily series
   * over their counted accounts.
   * "others" = the lightest held rows of a list with more than 15 held ones, folded into one row
   * after the heaviest 14 (an investment glance only): `members` are the folded rows, `slug` the
   * group the list belongs to, `label` empty — `label_i18n_key` takes `count` = `members.length` —
   * and `route_path` empty. Its figures are its rows' sums, `held` true.
   */
  kind: "group" | "account" | "linked_cards" | "liquidated" | "others";
  /** Group and linked-cards rows; a liquidated row: the group whose list it folds. */
  slug: string | null;
  /** Account rows. */
  account_id: number | null;
  /** The nav label / account name (the server's; translate `label_i18n_key` when present). */
  label: string;
  label_i18n_key: string | null;
  /** An account row's marks of a history not all on file (the dashboard row's): the first document's day, the first movement no stored price reaches, the day of the statement it is valued from. */
  history_missing_before?: string;
  price_history_missing_from?: string;
  valued_from_statements_on?: string;
  route_path: string;
  /**
   * The id of this child's line in the grouped valuation block / bar key in the grouped P/L bars
   * (`nav_grouped_blocks.grouped`, `nav_grouped_bars.grouped`: a synthetic negative id for a
   * bucket line, the account's own id when the page draws per-account lines), so the client takes
   * its colour from the same colour map the charts use; null for the total row and for basket members.
   */
  chart_line_account_id: number | null;
  color_rgb: string | null;
  /** Today, display unit. */
  value: Money;
  /**
   * value ÷ the group's value (0..1); 1 on the total row; 0 when sold out. On a cash glance the
   * base is the accounts' positive balances (0 for an account worth 0 or less and for the cards).
   * Null when that base is not positive (there is no whole to be a part of); the liquidated fold and
   * the cards row, whose weight is never shown, are 0 even then.
   */
  share: number | null;
  /** The card's chained %s (a child: `row_pct`; the total row: `parent_pct`; an account: its row's `pct_*`). The day's is the regular session's. */
  day_pct: number | null;
  month_pct: number | null;
  year_pct: number | null;
  /** Lifetime P/L (the card's `delta_total`, the row's `delta_total`). */
  total_pl: Money | null;
  /** Compounded all-time return (the `total` % cell, the row's `pct_total`). */
  total_pct: number | null;
  /** Lifetime aportes (net deposits). */
  deposits: Money | null;
  /**
   * The day's, the month's and the year's P/L and net aportes, the figures behind the `*_pct`
   * cells (a child: the card's `child[period]` `delta_period` / `deposits_period`; the total row:
   * `parent[period]`; an account: its row's `delta_*` / `deposits_*`; a liquidated row: its rows'
   * sums). The day's P/L is the regular session's, off-hours trades apart in `off_hours`. Null on a cash glance and on the linked cards' row.
   */
  period_figures: GroupGlancePeriodFiguresDto | null;
  /**
   * A cash glance's rows: the balance in the currency each account holds, one entry per currency,
   * largest value in the display unit first (an account has one; a group one per currency its
   * accounts hold; the linked cards their peso total, negative). Empty on an investment glance.
   */
  native: Money[];
  /**
   * A cash glance's rows: today's value less the value at the end of the previous month / year,
   * each at its own day's rate, in the display unit. Null on an investment glance.
   */
  change: { month: Money; year: Money } | null;
  /** Holds something today. */
  held: boolean;
  /** One year ending today, own scale: up to ~60 points, x/y in 0..1 (x by calendar day from today−364). */
  spark: { x: number; y: number }[];
  /**
   * The same year as performance: the row's daily returns (the ones its % cells compound) chained
   * from its first held day in the window, on one scale per level drawn together — the total with
   * the page's rows (`perf_zero_y` is 0 %), a row's members with each other (that row's
   * `members_perf_zero_y`); no point before it first held something or after it sold out.
   */
  perf_spark: { x: number; y: number }[];
  /**
   * The price of one unit of what the row holds (shares, cuotas or coins of one kind), null on a
   * cash glance, the linked-cards and liquidated rows and any row that holds no units or two kinds.
   * `in_unit`: the value over the units in the display unit. `native`: the average quote price
   * weighted by units, in the currency every member quotes in; null when they quote in several.
   */
  unit_price: GroupGlanceUnitPriceDto | null;
  /** Where 0 % sits on the scale of this row's members' `perf_spark` (0..1); null without members. */
  members_perf_zero_y: number | null;
  /**
   * The rows under a child row: a basket's member accounts, any other child group's own rows (its
   * sub-groups and accounts, as its page lists them, each sub-group with its own rows in turn; on a
   * cash glance one level only); empty for an account and the total row. A liquidated row's are the rows it folds,
   * each as it would stand in the list (a page's folded child group keeps its own members).
   */
  members: GroupGlanceRowDto[];
}

/** One period of a glance row: its P/L and its net aportes, in the display unit (null when unknown). */
export interface GroupGlancePeriodFigureDto {
  pl: Money | null;
  deposits: Money | null;
  /**
   * The day only: what off-hours trades add on top of the day's P/L (shown value − regular value),
   * left out when no member is priced off-hours.
   */
  off_hours?: Money;
}

export type GroupGlancePeriodFiguresDto = Record<"day" | "month" | "year", GroupGlancePeriodFigureDto>;

/** One currency of a cash group: what its accounts hold in it. */
export interface GroupGlanceCurrencyDto {
  currency: string;
  /** Σ of the balances held in the currency, in that currency. */
  native: Money;
  /** The same balances in the display unit (Σ of the accounts' values). */
  value: Money;
  /** value ÷ Σ of the currencies' positive values (0..1); 0 for a currency worth 0 or less. */
  share: number;
}

/** What a cash group's page shows in place of the investment figures (`GroupGlanceDto.cash`). */
export interface GroupGlanceCashDto {
  /** The accounts' balances by the currency they hold, largest value first; the linked cards are not in it. */
  by_currency: GroupGlanceCurrencyDto[];
  /**
   * What the linked credit cards owe, as the negative amount the group's value nets; null for a
   * group that nets none (or cards owing nothing).
   */
  linked_cards: { label: string; label_i18n_key: string | null; route_path: string; value: Money } | null;
  /**
   * The change of the group's value over the day, the month and the year (today less yesterday's,
   * the previous month-end's and the previous year-end's value, each at its own day's rate): `pl`
   * is the change, `pct` always null, `share` its size against the largest of the three.
   */
  change: { day: PositionGlancePeriodDto; month: PositionGlancePeriodDto; year: PositionGlancePeriodDto };
}

/** The group page's «at a glance» block (`groupGlance.ts`); the client only picks and formats. */
export interface GroupGlanceDto {
  slug: string;
  title: string;
  unit: DisplayUnitCode;
  /**
   * "investment": a group at or under «Inversiones». "cash": a group of the cash bucket — no
   * return figures (`composition` null, the rows' % and P/L null, no `perf_spark`), `cash` set,
   * and `value` the node's value by the node-value rule: its accounts less the linked cards where
   * the group nets them, so the rows add up to it.
   */
  kind: "investment" | "cash";
  /** A cash group's own figures; null on an investment glance. */
  cash: GroupGlanceCashDto | null;
  value: Money;
  /**
   * `day` and `periods` are the group's page card on both kinds: its P/L and %. On a cash glance
   * that is the result of holding the cash (the fx on another currency, interest, fees), without
   * the linked cards — not the change of the balance, which is `cash.change`.
   */
  day: PositionGlancePeriodDto;
  /**
   * Summed over the group's member accounts on the last day any held something (today while one
   * does), the basket composition's rule; null when the deposited figure cannot be computed and
   * on a cash glance.
   */
  composition: PositionGlanceDto["composition"];
  periods: { day: PositionGlancePeriodDto; month: PositionGlancePeriodDto; year: PositionGlancePeriodDto };
  /** The total row (the group itself). */
  total: GroupGlanceRowDto;
  /** Children: held ones heaviest first, then sold-out ones (by total P/L magnitude). */
  rows: GroupGlanceRowDto[];
  /** Where 0 % sits on the scale of the total's and the rows' `perf_spark` (0..1, from the bottom). */
  perf_zero_y: number;
}

/** One member account of a basket, as the breakdown block lists it. */
export interface BasketGlanceMemberDto {
  account_id: number;
  /** The account's name (the dashboard row's). */
  name: string;
  /** The member's own page (`/account/<id>`). */
  route_path: string;
  /** Today's value in the display unit (the dashboard row's `current_value`, the card's member figure). */
  value: Money;
  /**
   * Share of the basket, 0..1: value ÷ Σ of the members' positive values (so the shares of the
   * members with a positive value add up to 1); 0 for a member worth 0 or less.
   */
  share: number;
  /** True while the member holds something today (units, or a cash balance). */
  held: boolean;
  /** The units held today (the dashboard row's position); null for a cash member. */
  units: { amount: number; kind: UnitsKind } | null;
  /**
   * A unit-position member that holds units today: its unit price and average cost, the same
   * figures its own page shows (`positionGlance.ts`: today's price, the FIFO average cost of the
   * units held, compared at the quote currency's minor digits). Null for a cash member and for a
   * member that holds no units today.
   */
  quote: {
    /** In the quote currency. */
    price: Money;
    price_as_of: string;
    /** Average cost per unit, in the quote currency. */
    average_cost: Money;
    /** The colour of the member's price pill. */
    price_vs_cost: PositionGlancePricingDto["price_vs_cost"];
  } | null;
}

/** A point of the basket's value index: its level (1 = the day before its first return) and its place on the chart. */
export interface BasketGlanceSparkPointDto {
  date: string;
  /** The index level: the basket's daily flow-adjusted returns compounded (a growth factor, not money). */
  level: number;
  /** Position 0..1 on the range's time axis (`from` = 0, `to` = 1), by calendar day. */
  x: number;
  /** Height 0..1 between the sparkline's `low` (0) and `high` (1). */
  y: number;
}

/**
 * The basket's value index over one range — the same axis and held-stretch rules as a position's
 * price sparkline (`PositionGlanceSparklineDto`), with index levels in place of unit prices.
 */
export interface BasketGlanceSparklineDto {
  range: PositionGlanceSparkRange;
  /** N days ending today (today included); `total` starts at the index's first day. */
  from: string;
  to: string;
  /** At most ~150 points (evenly sampled; first and last kept); the last is today's level. */
  points: BasketGlanceSparkPointDto[];
  /** The vertical range: covers the range's points and the cost level when there is one. */
  low: number;
  high: number;
  /**
   * The cost reference line's height (0..1): the level at which the basket would be worth its
   * deposited capital — the level on `composition.as_of` × deposited ÷ value on that day (the
   * holdings of that day moving with the index, no further flows). It reads like a position's
   * average-cost line: the cost of what is held now, drawn across the history. Null when the
   * composition is null, its deposited capital is ≤ 0 (all capital withdrawn: no cost level) or
   * the basket was worth nothing then.
   */
  cost_y: number | null;
  /** The stretches any member held something, as 0..1 positions on the axis (ascending, apart). */
  held: { start: number; end: number }[];
}

/**
 * The basket page's «at a glance» block: a portfolio group declared a basket, shown as one
 * position. Every figure, share and comparison is decided by the server (`basketGlance.ts`); the
 * client formats and lays out. Money in the display unit is `{value, currency: unit}`.
 */
export interface BasketGlanceDto {
  /** The group's slug and label (the title line). */
  slug: string;
  title: string;
  unit: DisplayUnitCode;
  /** Today's value: the group's page card value (`card_metrics_by_slug[slug].value.parent`). */
  value: Money;
  /** The members, heaviest first (value descending, then name). */
  members: BasketGlanceMemberDto[];
  /**
   * value = deposited + state bonus + price + dividends, summed over the members on the last day
   * the basket held anything (today while any member holds units or cash), built by the account
   * composition's own rule (`compositionFromParts` in `positionGlance.ts`, the segment rules of
   * `PositionGlanceDto.composition`). A cash member's money counts as deposited capital (its own
   * result — fees, interest — lands in `price`); money moved between members nets out. Null as
   * the account's is (a deposited figure that cannot be computed).
   */
  composition: PositionGlanceDto["composition"];
  /** The basket's value index, one block per `PositionGlanceSparkRange`, in that order; empty when it has no daily return yet. */
  sparklines: BasketGlanceSparklineDto[];
  /** Día / mes / año: the group card's own metrics (`parent` variant P/L, `parent_pct` %). */
  periods: { day: PositionGlancePeriodDto; month: PositionGlancePeriodDto; year: PositionGlancePeriodDto };
}

/** `GET /api/dashboard/page-bundle` — home dashboard in one response. */
export interface DashboardPageBundleResponse {
  dash: DashboardResponse;
  ts: ValuationTimeseriesResponse;
  fx_coverage: FxCoverage | null;
  inversionesPerf: InversionesPerfMonthlyResponse;
  upcoming_payments: UpcomingPaymentsDto;
  /** «Últimos movimientos»: the whole window the home tile scrolls through, in this bundle so it changes with «Upcoming» and the strip. */
  latest_movements: LatestMovementsResponse;
}

/**
 * One period of the home «PL inversiones» combo, built on the server
 * (`inversionesPerfSeries.ts`): class P/L bars, Σ Δ, the YTD and all-time running P/L.
 */
export interface InversionesPerfPoint {
  as_of_date: string;
  delta_retirement: number;
  delta_brokerage: number;
  delta_combined: number;
  ytd_combined: number;
  accumulated_earnings: number;
  /** Fractions (0.05 = 5%), null where the period has no return. Compounded by the server. */
  pct_retirement: number | null;
  pct_brokerage: number | null;
  /** Inversiones' return over the period, its YTD and its all-time return through the point. */
  pct_combined: number | null;
  ytd_pct: number | null;
  accumulated_pct: number | null;
}

/** One calendar year of the «%» view: each return is compounded from the months by the server. */
export interface InversionesYearlyPctPoint {
  as_of_date: string;
  pct_retirement: number | null;
  pct_brokerage: number | null;
  pct_combined: number | null;
  ytd_pct: number | null;
  accumulated_pct: number | null;
}

/** The page bundle's `inversionesPerf`: one point per month of the inversiones consolidation. */
export interface InversionesPerfMonthlyResponse {
  unit: DisplayUnitCode;
  points: InversionesPerfPoint[];
  /** One point per calendar year (a year's % is not a sum of its months' %). */
  yearly_pct: InversionesYearlyPctPoint[];
}

export type ConsolidatedMonthlyPerfRow = {
  as_of_date: string;
  closing_value: number;
  prior_closing: number | null;
  net_capital_flow: number;
  stock_units_inflow: number;
  nominal_pl: number | null;
  pct_month: number | null;
  ytd_nominal_pl: number | null;
  cumulative_nominal_pl: number | null;
  /**
   * The YTD % at this row's date: the scope's daily returns of the row's calendar year compounded
   * through its date — the Rentabilidad YTD rule (`periodPctDailyChain.ts`). Absent where the
   * scope keeps the one-step % (liability-only scopes, a legacy group sub-tab) — those % are a
   * cost, not a return; null when no day of the year has a return. On a yearly row it is the
   * latest month's (= the year's YTD through its last month).
   */
  ytd_pct?: number | null;
  /**
   * The debt of a card this row counts is not known on its closing day (server `cards/cardDebtGaps.ts`): `partial`, the
   * close is everything else; `unknown`, `closing_value` is an earlier month's and must not be shown as this one's.
   */
  card_debt?: "unknown" | "partial";
  /** Net worth's server-paginated rows only: the month's (or year's) income and expenses. */
  income?: number;
  expenses?: number;
};

export interface GroupConsolidatedTablesResponse {
  unit: DisplayUnitCode;
  group_slug: string;
  account_monthly: {
    account_id: number;
    name: string;
    bucket_slug: string;
    notes: string | null;
    monthly: AccountMonthlyPerformanceRow[];
  }[];
  consolidated_monthly: ConsolidatedMonthlyPerfRow[];
  /** The server's yearly rollup of `consolidated_monthly`, newest first. */
  consolidated_yearly: ConsolidatedMonthlyPerfRow[];
  /** Chained flow-adjusted period returns; null for non-investment groups. */
  period_returns: PeriodReturnsPayload | null;
}

/** `GET /api/groups/:slug/period-returns` — the Rentabilidad table alone (home dashboard). */
export interface GroupPeriodReturnsResponse {
  unit: DisplayUnitCode;
  group_slug: string;
  period_returns: PeriodReturnsPayload | null;
}

/** Server-side paginated response shape. */
export type Paginated<T> = {
  rows: T[];
  total: number;
  page: number;
  page_size: number;
};

/** `GET /api/groups/:slug/consolidated-monthly` — server-paginated detalle por mes. */
export type GroupConsolidatedMonthlyPageResponse = Paginated<ConsolidatedMonthlyPerfRow> & {
  unit: DisplayUnitCode;
  group_slug: string;
  period: "month" | "year";
};

/** `GET /api/groups/:slug/flows` and `GET /api/accounts/:id/flows` */
export type FlowsApiRow = {
  id: number;
  key: string;
  account_id: number;
  account_name: string;
  /** Portfolio bucket (nav leaf) the account files under; null when it has no tree link. */
  bucket_slug: string | null;
  /**
   * Native amount in `currency`. CLP rows are the signed per-account delta; non-CLP rows
   * carry the stored amount unsigned (direction lives in `transfer_direction`/`flow_type`).
   * Cross-currency conversions add the to-leg as `counter_amount`/`counter_currency`.
   */
  amount: number;
  currency: string;
  counter_amount: number | null;
  counter_currency: string | null;
  occurred_on: string;
  /** The stored note, as the movement editors edit it; never shown by the list. */
  note: string | null;
  /** The name the row shows (the expense lines' name rule over the note); null when the movement has no note. */
  name: ShownName | null;
  /** The stored text behind `name`, for the row's tooltip only. */
  name_detail?: ShownNameDetail;
  units_delta: number | null;
  /** A fund switch's to-leg units; null on every other row. */
  counter_units_delta: number | null;
  flow_kind: string | null;
  flow_type: string;
  /** The type the row shows, worded by the client (`flowTypeNameText`). */
  flow_type_name: FlowTypeName;
  counterpart_account_id: number | null;
  counterpart_account_name: string | null;
  transfer_direction: "out" | "in" | null;
  /** A transfer's origin and target, whichever account views it; null on a single-account movement. */
  from_account_id: number | null;
  from_account_name: string | null;
  to_account_id: number | null;
  to_account_name: string | null;
  /** Money into or out of the row's account; null only on a movement of nothing. */
  money_direction: "in" | "out" | null;
  /** Bank date lies after today; today's balance already includes the row. */
  forward_posted: boolean;
  /** A transfer between two accounts of the page, shown once from its origin (group flows). */
  internal: boolean;
  /** The account at the other end of a link a person made between a withdrawal and its bank credit; null on every other row. */
  linked_account_name: string | null;
  /** The target's bucket on an internal transfer; null otherwise. */
  counterpart_bucket_slug: string | null;
};

export type FlowsFilterOptions = {
  years: string[];
  /** Each `flow_type` on the rows, with its name (currencies null when its rows name several). */
  types: { value: string; name: FlowTypeName }[];
  accounts: { id: number; name: string }[];
  /** Portfolio buckets present in the rows; labels resolve like sidebar nav nodes. */
  buckets: { slug: string; label: string; label_i18n_key: string | null }[];
};

export type FlowsPageResponse = Paginated<FlowsApiRow> & {
  filter_options: FlowsFilterOptions;
};

/**
 * One row of a glance page's table as the nav tree states it (`glance_rows`): its key as the
 * client's table keys it (`a:<id>`, `g:<slug>`, `l:<page slug>` for the liquidated fold,
 * `o:<page slug>` for the others fold, `c:<slug>` for the linked cards), its label (or i18n key) and, for the fold, how many rows it holds.
 */
export interface NavGlanceRowDto {
  key: string;
  label: string;
  label_i18n_key?: string | null;
  count?: number;
  /** `false` on a row that holds nothing (a sold-out child, the liquidated fold): drawn as sold. */
  held?: false;
  /** `"others"` on the fold of the lightest held rows (it holds something: drawn as a fold, not as sold). */
  fold?: "others";
}

/**
 * Label key of the grouped charts' «Others (n)» band (`name_i18n_params`: `{ count }`), the bands
 * past the page's band budget folded into one (groupChartBuckets.ts); registered for keyIntegrity.
 */
export type ChartBandI18nKey = "charts.othersBand";

/** One grouped chart line's metadata, server-emitted on the nav tree (see `chart_buckets`). */
export interface ChartBucketLineMetaDto {
  data_key: string;
  /** Synthetic negative account id — same id the real grouped block's line carries. */
  account_id: number;
  dep_key: string;
  bar_data_key: string;
  name: string;
  name_i18n_key: string | null;
  /** Params of `name_i18n_key` (the «Others (n)» band's `count`). */
  name_i18n_params?: Record<string, string>;
  color_rgb: string | null;
  /** The «Others» band only: the folded bands' names, heaviest first. */
  member_names?: string[];
}

export interface NavNodeChartBucketsDto {
  grouped?: ChartBucketLineMetaDto[];
  ungrouped?: ChartBucketLineMetaDto[];
  /** Pasivos pages: single grouped mode, no Agrupado toggle. */
  liab?: ChartBucketLineMetaDto[];
}

export interface NavTreeNodeDto {
  node_id: string;
  slug: string;
  label: string;
  label_i18n_key: string | null;
  route_path: string;
  active_prefix: string | null;
  nav_end: boolean;
  show_leaf_hyphen: boolean;
  account_id: number | null;
  portfolio_group_id: number | null;
  /** A Pasivos group's `liability_groups.id` (its colour target); absent elsewhere. */
  liability_group_id?: number;
  /** Master account when `account_id` is a liability-view leaf (CC purchases, cupo, ledger). */
  expense_account_id: number | null;
  expense_account_slug: string | null;
  asset_group_slug: string | null;
  kind_slug: string | null;
  dashboard_bucket_slug: string | null;
  exclude_from_parent_total?: boolean;
  /**
   * Group nodes: the group is declared a basket (`portfolio_groups.basket`, set from the panel's
   * group editor) — a managed set of holdings shown as one position. Absent on leaves.
   */
  basket?: boolean;
  /**
   * The node's page is an investment group page (`group_glance` on its nav-context): a group at
   * or under «Inversiones» that is not a basket. False on every other node.
   */
  investment_glance: boolean;
  /**
   * The node's page is the same group page in its cash form (`group_glance.kind` "cash"): a group
   * of the cash bucket that is not a basket. False on every other node.
   */
  cash_glance: boolean;
  api_group: string | null;
  api_subgroup: string | null;
  color_rgb: string | null;
  /** An account leaf drawn in another colour than its own (a small account of a crowded bucket): its own, for the pickers. */
  stored_color_rgb?: string;
  color: string | null;
  /** `nav_bucket` = sidebar grouping only (e.g. inversiones, efectivo). */
  group_kind: "bucket" | "reference" | "nav_bucket" | "liability_group";
  /** Long zero tail: listed for chart history; omitted from group tables and strip cards. */
  chart_inactive?: boolean;
  /**
   * Group nodes: the node's card balance at yesterday's close in pesos (`cardOrderValue`,
   * navGlanceOrder.ts), the order the pending strip draws its detail cards in. Never shown.
   */
  card_order_value?: number;
  /**
   * Group nodes whose strip breakdown holds more than `STRIP_BREAKDOWN_MAX_LINES` blocks: the
   * block keys (`a:<account id>` / `g:<slug>`) ranked by yesterday's value in pesos, the order
   * the pending strip caps its breakdown in. Absent when every block fits.
   */
  strip_block_order?: string[];
  /**
   * The same for each list of lines under a head line the card draws past the cap, keyed by the
   * parent group's slug (a group heads one list in a card).
   */
  strip_nested_order?: Record<string, string[]>;
  /** A property account leaf: its loan's account id (`loan_of`), the strip's pending real-estate lines. */
  loan_account_id?: number;
  /**
   * A card leaf of a credit-card Pasivos group: whether the group page's lanes draw the card
   * (`cardHasGroupLane`: it still bills), so their pending frame draws a row only for it. Absent on
   * every other node.
   */
  has_cc_lane?: boolean;
  /**
   * Group nodes: every account id in the subtree as the server links it, the chart-inactive
   * leaves the tree omits included — card metrics, table coverage and the value map read
   * membership from here, never from slug prefixes. Absent on account leaves.
   */
  member_account_ids?: number[];
  /**
   * Group nodes: the account leaves directly under the group that the tree leaves out because they
   * hold nothing today (`chart_inactive`), as the leaves they would be. Absent when there are none.
   * The strip decides an account's line by its own dashboard row, so it reads them beside
   * `children`: the tree and the figures are two requests and may be fetched a write apart.
   */
  inactive_account_children?: NavTreeNodeDto[];
  /**
   * Groups from elsewhere in the tree that belong on this node's page as sibling cards
   * (Efectivo hosts the Pasivos credit-card group, whose balance nets into its total).
   * Server-declared from the single-source chart reference overlays; resolve against the
   * sidebar nav — an unknown slug is skipped, never synthesized.
   */
  linked_card_slugs?: string[];
  /**
   * Grouped chart structure for this node's page — the same bucket lines the real grouped
   * blocks carry, so the loading skeleton renders the final chart shape (grouped from first
   * paint). Absent ⇔ the real payload has no grouped blocks for this node.
   */
  chart_buckets?: NavNodeChartBucketsDto;
  /**
   * A glance page's table rows in its order (`navGlanceOrder.ts`): held children heaviest first by
   * yesterday's value, the sold-out ones (folded into one liquidated row on an investment page),
   * the linked cards' row on a cash group that nets them — so the table's pending rows are the
   * loaded table's rows, where it will hold them. Present on every glance page node.
   */
  glance_rows?: NavGlanceRowDto[];
  children: NavTreeNodeDto[];
}

export interface SidebarNavResponse {
  /** `DTO_SCHEMA_VERSIONS.sidebar_nav`: the client stores this payload under that version. */
  schema_version: (typeof DTO_SCHEMA_VERSIONS)["sidebar_nav"];
  dashboard: NavTreeNodeDto | null;
  /** `portfolio_groups.slug = net_worth` — label for home route and page title. */
  net_worth: NavTreeNodeDto | null;
  main: NavTreeNodeDto[];
  flows: NavTreeNodeDto | null;
  /** The calendar page's link (`/calendar`), drawn right after «Flujos». */
  calendar: NavTreeNodeDto | null;
  projections: NavTreeNodeDto | null;
  wealth_percentile: NavTreeNodeDto | null;
  tax_return: NavTreeNodeDto | null;
  rates: NavTreeNodeDto | null;
}
