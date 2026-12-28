import type { DTO_SCHEMA_VERSIONS } from "./schemaVersions.js";
import type { AccountPositionSnapshot, FxConversionWarning, DisplayUnitCode } from "./core.js";
import type { CardClosingDto, CardOwedUnknownDto, CcFacturadoBarSegments, StatementGapSpanDto } from "./creditCard.js";
import type { OffHoursSession } from "./market.js";
import type { ValuationIncompleteBlockDto } from "./valuationIncomplete.js";

/**
 * One dashboard account row. Every money field is in the payload's `unit` (the request's display
 * unit): one value, never a pair. Pesos are the ledger's own unit, so in CLP a value is never
 * missing; in any other unit null means the conversion had no rate (`fx_missing`).
 */
export interface DashboardAccountRow {
  account_id: number;
  name: string;
  notes?: string | null;
  group_slug: string;
  group_label: string;
  bucket_slug?: string;
  bucket_label?: string;
  /** Top-level NW dashboard bucket from asset_groups ancestry (server-computed). */
  dashboard_bucket_slug?: string;
  /** Optional on dashboard/page-bundle rows (server `DashboardAccountStats.category_slug?`). */
  category_slug?: string;
  category_label: string;
  /** Lifetime net deposits. */
  deposits: number | null;
  /** Nominal P/L for the current calendar month (or latest month in series). */
  delta_month?: number | null;
  delta_year?: number | null;
  delta_total?: number | null;
  deposits_month?: number | null;
  deposits_year?: number | null;
  /** Day window = (the account's live day anchor, Chile today] (`liveDayAnchor.ts`). */
  deposits_day?: number | null;
  /** The live day's P/L at regular-session prices: the session's change, off-hours trades left out. */
  delta_day?: number | null;
  /**
   * What off-hours trades add on top of the regular session (shown value − regular value), while
   * off-hours prices are shown and they moved the account; absent otherwise.
   */
  off_hours_delta?: number;
  /**
   * The part of `current_value` a return leaves out of its legs (server `valuationIncomplete.ts`: an
   * account with no statable value, a position's shares of unknown cost); absent when none is. The
   * row's prior closes, deposits, P/L and % are already the return's.
   */
  return_excluded_value?: number;
  prior_day_close?: number | null;
  prior_month_close?: number | null;
  prior_year_close?: number | null;
  current_value: number | null;
  valuation_as_of: string | null;
  /** The unit could not resolve a rate for the balance or the deposits. */
  fx_missing?: boolean;
  position?: AccountPositionSnapshot | null;
  /** True when monthly closes show a long zero tail (same rule as chart tail clip). From `/api/dashboard`. */
  chart_inactive?: boolean;
  /** When 1, listed in nav/charts but omitted from bucket totals, class Total, NW cash bucket. */
  exclude_from_group_totals?: number;
  /**
   * An account whose history starts after it did: a position held before its first document while nothing states the
   * earlier shares, or a bank account or card other accounts prove was moving money (`accountEarlyHistory.ts`). The
   * first document's day. Absent otherwise.
   */
  history_missing_before?: string;
  /** A stock whose stored prices do not reach back to its first movement yet (the next end-of-day sync loads them): that movement's day. Absent otherwise. */
  price_history_missing_from?: string;
  /** An account whose value is the balance its last mailed statement printed: that balance's day (`unemploymentFundStatements.ts`). Absent otherwise. */
  valued_from_statements_on?: string;
  /**
   * A card whose debt after the day `after`, a bill's, is not known, so its value is null and no total counts it. Absent
   * otherwise. Why (`cards/cardDebtKnown.ts`): another card may have replaced it, or statements of it are missing.
   */
  owed_unknown?: CardOwedUnknownDto;
  /** A card a person marked as closed, or may. Absent otherwise. */
  card_closing?: CardClosingDto;
  /** True when any linked global sync source is currently stale. */
  sync_stale?: boolean;
  /** Set when today's value is an off-hours trade's price (the off-hours setting); absent otherwise. */
  price_session?: OffHoursSession;
  /** The off-hours trade's time (ISO), with `price_session`. */
  price_traded_at?: string;
  /** Flow-adjusted period returns in the unit (server-computed ratios, compounded daily). */
  pct_day?: number | null;
  pct_month?: number | null;
  pct_year?: number | null;
  pct_total?: number | null;
  /**
   * The day as a card shows it: the regular session's change plus what off-hours trades add, and
   * its %; equal to `delta_day` / `pct_day` when no off-hours trade priced the row.
   */
  day_change?: { delta: number | null; pct: number | null };
  /** The old all-time figure: P/L acumulado ÷ net deposits (`pct_total` is the compounded return). */
  pct_total_on_deposits?: number | null;
  /** The account page draws a Rentabilidad table (an investment account). */
  has_period_returns?: boolean;
  /** A property's loan: the mortgage its net equity is net of (null for any other account). */
  loan_account_id?: number | null;
}

export interface DashboardLinkedBalanceRow {
  slug: string;
  label: string;
  label_i18n_key: string;
  /** In the payload's unit (null: no rate). */
  value: number | null;
  route_path: string;
}

export interface DashboardLayoutCardRow {
  slug: string;
  label: string;
  label_i18n_key: string | null;
  sort_order: number;
  bucket_slug: string;
  card_css: string | null;
  route_path?: string | null;
  linked_balances?: DashboardLinkedBalanceRow[];
}

/**
 * Net worth and each net-worth bucket (keyed by bucket slug) in the payload's unit. Null: no
 * account of the bucket had a value that day; net worth is the sum of the buckets that have one.
 */
export interface DashboardBucketCloseTotals {
  net_worth: number | null;
  buckets: Record<string, number | null>;
}

export interface DashboardPriorCloses {
  month_end: string;
  year_end: string;
  /** Yesterday (day window anchor). */
  day_end?: string | null;
  month: DashboardBucketCloseTotals;
  year: DashboardBucketCloseTotals;
  day?: DashboardBucketCloseTotals;
}

/** Live NW bucket totals + prior closes, in the payload's unit. */
export interface DashboardNwBucketTotals extends DashboardBucketCloseTotals {
  prior_closes: DashboardPriorCloses;
}

/** One period slice of server-computed nav card metrics, in the payload's unit. */
export interface NavCardPeriodMetricsDto {
  deposits: number | null;
  delta_total: number | null;
  deposits_period: number | null;
  delta_period: number | null;
  /**
   * Day only, both present or both absent (no row priced off-hours): `delta_period` is the day's
   * one change, off-hours trades included; these are its two parts — the regular session's change
   * (Σ of the rows' `delta_day`) and what off-hours trades add (Σ of their `off_hours_delta`).
   */
  regular_session_delta?: number | null;
  off_hours_delta?: number;
}

export interface NavCardMetricsVariantDto {
  day: NavCardPeriodMetricsDto;
  month: NavCardPeriodMetricsDto;
  year: NavCardPeriodMetricsDto;
}

/** Mirror of server `NavCardValueDto`: a nav node's balances in the unit, picked, never re-summed. */
export interface NavCardValueDto {
  /** The detail card's balance (a cash child: the CC-netted cash bucket). */
  child: number | null;
  /** The node's own page summary card and accounts-table «Total» row. */
  parent: number | null;
  /** Σ of the member rows the card covers, never netted (a card breakdown line). */
  members: number | null;
  /** The same rows' day change, off-hours folded in (a breakdown line's day; its % is `row_pct.day`). */
  members_day: number | null;
  fx_missing: boolean;
  sync_stale: boolean;
  /** Some subtree row is priced by an off-hours trade (the off-hours setting). */
  off_hours: boolean;
  /** The session of the subtree's most recent off-hours trade; null when `off_hours` is false. */
  off_hours_session: OffHoursSession | null;
  /** That trade's time (ISO); null when `off_hours` is false. */
  off_hours_traded_at: string | null;
}

/**
 * One period's flow-adjusted return cell in the unit. Only the `total` cell carries
 * `on_deposits` (P/L acumulado ÷ net deposits, the pre-compounding framing). Only the `day` cell
 * carries `regular_session`, the % without off-hours trades, and only when a row is priced off-hours.
 */
export interface NavPctCell {
  value: number | null;
  on_deposits?: number | null;
  regular_session?: number | null;
}

export type NavPctByPeriod = Record<"day" | "month" | "year" | "total", NavPctCell>;

/**
 * A capped breakdown (mirror of server `NavBreakdownCapDto`). Blocks are keyed `a:<account id>` /
 * `g:<group slug>`; the client draws the `shown` ones in its own order and cuts the rest, and
 * throws when its blocks are not exactly `shown` + `hidden`.
 */
export interface NavBreakdownCapDto {
  /** The heaviest blocks, by their head line's value. */
  shown: string[];
  /** The blocks the closing line stands for, heaviest first. */
  hidden: string[];
  /** Σ of the hidden blocks' head values in the unit; null when none has one. */
  hidden_value: number | null;
}

/**
 * Server-computed card figures per nav-tree group slug (server/src/dashboardNavCardMetrics.ts).
 * `child` = the node as a strip detail card; `parent` = the node as its page's compact card.
 * The client renders these — it never re-sums account rows for a group's balance or metrics.
 */
export interface NavCardMetricsDto {
  value: NavCardValueDto;
  /**
   * The card's breakdown past `STRIP_BREAKDOWN_MAX_LINES` blocks: which blocks it draws and what
   * the closing «+N more» line stands for. Absent when every block fits.
   */
  breakdown_cap?: NavBreakdownCapDto;
  /** The same cut for a list of lines under a head line (a group's children), keyed by the group's slug. */
  breakdown_nested_caps?: Record<string, NavBreakdownCapDto>;
  child: NavCardMetricsVariantDto;
  parent: NavCardMetricsVariantDto;
  /**
   * The node's flow-adjusted return as one row of its parent's accounts table (a bucket
   * listed beside accounts — Portafolio IPSA among Acciones' stocks), per period.
   */
  row_pct: NavPctByPeriod;
  /** The node's own return over the `parent` scope — its page's «Total» row. */
  parent_pct: NavPctByPeriod;
  /** The liquidated rows of the node's accounts table, grouped as one row (absent: none). */
  liquidated?: NavLiquidatedRowsDto;
  /** The node's accounts its P/L and % leave out, wholly or in part (absent: none). */
  valuation_incomplete?: ValuationIncompleteBlockDto;
}

/** Mirror of server `NavLiquidatedRowsDto`. */
export interface NavLiquidatedRowsDto {
  /** Chart-inactive member accounts listed on their own. */
  account_ids: number[];
  /** Chart-inactive sub-buckets listed beside the node's accounts. */
  group_slugs: string[];
  metrics: NavCardMetricsVariantDto;
  /** Σ balance over the same rows, in the unit. */
  value: { value: number | null; fx_missing: boolean };
  row_pct: NavPctByPeriod;
}

/** The ETF behind a holding tile of a proxied fund (mirror of server `NavValueMapHoldingDto`). */
export interface NavValueMapHoldingDto {
  ticker: string;
  /** Share of the whole fund. */
  weight: number;
  /** The holding's share of the fund's period return, fraction of the fund, in the unit. */
  contribution_pct: Record<"day" | "month" | "year", number | null>;
  /** Calendar days in the period the fund held it, out of the period's days so far. */
  days_held: Record<"day" | "month" | "year", { held: number; total: number }>;
}

/** One tile / frame of the server-built value map (`value_map`). Mirror of server `NavValueMapNodeDto`. */
export interface NavValueMapNodeDto {
  /** `debt`: what a liability owes where the map nets it (the linked cards, a property's loan); its value is negative. */
  kind: "group" | "account" | "holding" | "debt";
  /**
   * Group slug, `account_<id>` for an account tile, `holding_<bucket>_<ticker|other>` for a
   * holding tile, `debt_linked_cards` / `debt_account_<loan id>` for a debt tile.
   */
  slug: string;
  account_id: number | null;
  label: string;
  label_i18n_key: string | null;
  route_path: string;
  /**
   * In the payload's unit, signed; null when the unit has no rate for it. The node is drawn at
   * |value|, a frame's children inside it in proportion to theirs. A frame that nets to a debt
   * (value < 0) holds only what is worth less than 0.
   */
  value: number | null;
  pct: Record<"day" | "month" | "year", number | null>;
  pl: Record<"day" | "month" | "year", number | null>;
  /** The nav group has group children (a frame). False for tiles. */
  frame: boolean;
  children?: NavValueMapNodeDto[];
  /** Leaf groups: what is drawn inside them (accounts, debts netted there); the page opens its first-level leaves into them. */
  leaf_accounts?: NavValueMapNodeDto[];
  /** Holding tiles only: the ETF behind the tile; null on the «Otros» (non-ETF sleeve) tile. */
  holding?: NavValueMapHoldingDto | null;
  /**
   * The root only, when nothing inside it is drawn: `no_value`, no account under it has a value;
   * `nets_to_zero`, what it holds and what it owes cancel exactly.
   */
  empty?: "no_value" | "nets_to_zero";
}

/** Full colour at ±bound (fractions), fixed per period by the server. */
export type NavValueMapColorBounds = Record<"day" | "month" | "year", number>;

export interface DashboardResponse {
  /** `DTO_SCHEMA_VERSIONS.nav_strip`: the client stores this payload under that version. */
  schema_version: (typeof DTO_SCHEMA_VERSIONS)["nav_strip"];
  /** The display unit of every money field of the payload. */
  unit: DisplayUnitCode;
  totals: DashboardNwBucketTotals & {
    deposits: number | null;
    liabilities: number | null;
  };
  allocation: {
    group_slug: string;
    group_label: string;
    value: number | null;
    /** `portfolio_groups` resolved color (`r,g,b`). */
    color_rgb?: string;
  }[];
  accounts: DashboardAccountRow[];
  /** Server-computed nav card metrics keyed by portfolio-group slug. */
  card_metrics_by_slug: Record<string, NavCardMetricsDto>;
  /** Net-worth value map (treemap) tree and its fixed colour bounds. */
  value_map?: NavValueMapNodeDto;
  value_map_color_bounds?: NavValueMapColorBounds;
  liabilities_breakdown?: {
    mortgage: number | null;
    credit_card: number | null;
  };
  /** Home bucket cards (order + bucket) from `portfolio_groups`; Patrimonio neto hero is not included. */
  dashboard_layout?: DashboardLayoutCardRow[];
  /** True when deposit totals could not be converted (missing fx_daily). */
  fx_conversion_error?: boolean;
  fx_conversion_warnings?: FxConversionWarning[];
}

/** `data` = account valuation / flows (tail-clip trailing zeros). `reference` = totals, NW, liquidity overlays. */
export type ValueSeriesType = "data" | "reference";

/**
 * Server-sent overview chart line label keys without a bucket-card counterpart. The literal
 * union registers them for i18n/keyIntegrity.test.ts (same role as SERVER_NAV_LABEL_I18N_KEYS).
 * (Liabilities/net-worth/bucket lines reuse their dashboard.* card keys.)
 */
export type OverviewChartLineI18nKey = "charts.overview.invested";

/**
 * Label keys of a property's «hipoteca» / «valor» overlay lines when a chart carries several
 * properties' pairs (`name_i18n_params`: `{ property }`); registered here like the ones above.
 */
export type DeptoOverlayLineI18nKey = "realEstate.mortgageOfProperty" | "realEstate.propertyValueOfProperty";

export interface TimeseriesAccountLine {
  account_id: number;
  name: string;
  /** i18n key for server-grouped bucket lines; client resolves at render (falls back to `name`). */
  name_i18n_key?: string | null;
  /** Params of `name_i18n_key` (a property's «hipoteca» / «valor» overlay names its property). */
  name_i18n_params?: Record<string, string>;
  dataKey: string;
  /** Set on every chart line: `data` = clip trailing zeros; `reference` = totals / overlays (not clipped). */
  valueSeriesType: ValueSeriesType;
  /** Cumulative deposits (CLP) through each date, same unit as valuations; thinner line in UI */
  depositDataKey?: string;
  /** Legend label for the deposit line when not the default "aportes acum." */
  deposit_series_name?: string;
  /** Omitted from class “Total” / dashboard buckets; still shown as its own line. */
  exclude_from_group_totals?: boolean;
  /** Chart line color as `r,g,b` (0–255), from DB. */
  color_rgb?: string;
  /** A grouped «Others (n)» band only: the folded bands' names, heaviest first (its tooltip lists them). */
  member_names?: string[];
}

/** One member of a server-built composition-share block (values 0..1, aligned to `dates`). */
export interface ProportionalSeriesLineDto {
  dataKey: string;
  name: string;
  name_i18n_key?: string | null;
  /** Params of `name_i18n_key` (the «Others (n)» band's `count`). */
  name_i18n_params?: Record<string, string>;
  color_rgb?: string | null;
  /** A grouped «Others (n)» band only: the folded bands' names, heaviest first. */
  member_names?: string[];
  /** Member identity for client color maps (the key the client color maps use). */
  account_id?: number;
  values: (number | null)[];
}

/** Composition timeseries (pie replacement): per-date shares summing to 1 where a base exists. */
export interface ProportionalSeriesBlockDto {
  dates: string[];
  series: ProportionalSeriesLineDto[];
}

/**
 * The liabilities coverage chart's amount view, on the coverage block's dates, in the payload's
 * unit: the total owed, the page's debt buckets that add up to it, and the reference lines as money.
 */
export interface CoverageAmountsBlockDto {
  dates: string[];
  owed: (number | null)[];
  debts: ProportionalSeriesLineDto[];
  references: ProportionalSeriesLineDto[];
}

/** All-time high of a net-worth line at one grain: the peak point's date and value in the payload unit. */
export interface NetWorthAthDto {
  as_of_date: string;
  value: number;
}

/** One peak per chart grain, each over the series that grain plots (see server `netWorthAllTimeHigh.ts`). */
export interface NetWorthAthByPeriod {
  /** Full-history daily walk (Diario). */
  day: NetWorthAthDto | null;
  /** Latest-dated overview point of each calendar month (Mensual). */
  month: NetWorthAthDto | null;
  /** Latest-dated overview point of each calendar year (Anual). */
  year: NetWorthAthDto | null;
}

export interface TimeseriesBlock {
  accounts?: TimeseriesAccountLine[];
  lines?: {
    dataKey: string;
    name: string;
    /** master.json key; the client resolves it at render and falls back to `name`. */
    name_i18n_key?: string;
    valueSeriesType: ValueSeriesType;
    /** Resolved from `portfolio_groups` for dashboard overview buckets. */
    color_rgb?: string;
    /** A reference level fixed in a currency (the USD milestones): in that display unit its value
     * is its own name, so the tooltip leaves it out. */
    level_currency?: DisplayUnitCode;
    /** The level's amount in `level_currency`; the client formats it as the line's name. */
    level_amount?: number;
    /** An added reference line (not one of the app's own) and its row. */
    custom?: boolean;
    reference_id?: number;
  }[];
  points: Record<string, string | number | null>[];
  /** USD milestone levels (in the block's unit) for chart anchor dates (month/year prior period ends). */
  referenceMilestoneByDate?: Record<string, Record<string, number | null>>;
  /** Server tail-clip: last visible date when every data series ends early (x-axis stops here). */
  chart_end_ymd?: string;
  /** Server tail-clip: data keys whose tails were nulled (`connectNulls={false}` on these lines). */
  tail_clipped_keys?: string[];
  /** The days a total here lacks a card's debt, because it is not known (server `cards/cardDebtGaps.ts`): hatched. Absent when there is none. */
  card_debt_gaps?: StatementGapSpanDto[];
}

/** Dashboard home, or `/api/...?group=` for class tabs */
export interface ValuationTimeseriesResponse {
  unit: DisplayUnitCode;
  /** Home: also carries the USD milestone reference lines (`usd_50k`, …) and their anchors. */
  overview?: Required<Pick<TimeseriesBlock, "lines" | "points">> &
    Pick<TimeseriesBlock, "referenceMilestoneByDate" | "card_debt_gaps"> & {
    /** Per-grain peaks of the net-worth line (this unit); absent on placeholder / keep-prev bundles. */
    ath?: NetWorthAthByPeriod | null;
  };
  group_slug?: string;
  /** Whole class tab: all accounts on one line chart (+ deposit lines) */
  accounts_in_group?: TimeseriesBlock;
  group_allocation_proportional?: ProportionalSeriesBlockDto;
  /** Home: asset-bucket composition shares (pie replacement). */
  allocation_proportional?: ProportionalSeriesBlockDto;
  /** Server-side "Agrupado" bucket blocks (built pre-clip; totals identical to accounts_in_group). */
  nav_grouped_blocks?: { grouped?: TimeseriesBlock; ungrouped?: TimeseriesBlock };
  nav_grouped_proportional?: ProportionalSeriesBlockDto;
  /** Pasivos grouped bucket block + shares (single mode — no Agrupado toggle). */
  liab_grouped_block?: TimeseriesBlock;
  liab_grouped_proportional?: ProportionalSeriesBlockDto;
  /** Pasivos: each reference line («Disponible», «Disponible total») ÷ the total owed (fraction). */
  reference_coverage?: ProportionalSeriesBlockDto;
  /** Pasivos: the same chart as amounts (present with `reference_coverage`). */
  reference_coverage_amounts?: CoverageAmountsBlockDto;
  /** Pasivos: the days the total owed lacks a card's debt; absent when no card has a statement gap. */
  reference_coverage_gaps?: StatementGapSpanDto[];
}

/** One NYSE-session point of `GET /api/dashboard/overview-daily` (values in the request unit). */
export interface DashboardOverviewDailyPoint {
  invested: number | null;
  liabilities: number | null;
  as_of_date: string;
  net_worth: number | null;
  real_estate: number | null;
  retirement: number | null;
  brokerage: number | null;
  cash_eqs: number | null;
  /** USD milestone reference levels (`usd_50k`, …) in the request unit, same keys as the
   * monthly overview's reference lines. */
  [usdMilestoneKey: `usd_${string}`]: number | null;
  /** The added reference lines' levels (`custom_ref_<id>`). */
  [customReferenceKey: `custom_ref_${string}`]: number | null;
}

/** Daily net-worth series for the day period view (calendar-day grid, last point live). */
export interface DashboardOverviewDailyResponse {
  unit: DisplayUnitCode;
  days: number;
  end_ymd: string;
  points: DashboardOverviewDailyPoint[];
  /** Home composition shares at day grain (same dataKeys as the monthly block). */
  allocation_proportional?: ProportionalSeriesBlockDto;
  /** Peak of the net-worth line (full-history daily walk, this unit); null when no day is finite. */
  ath: NetWorthAthDto | null;
  /** As `TimeseriesBlock.card_debt_gaps`. */
  card_debt_gaps?: StatementGapSpanDto[];
}

/** One calendar-day row of `GET /api/daily-series` (unit-converted; nulls = missing legs). */
export interface DailySeriesPointDto {
  as_of_date: string;
  value: number | null;
  flow: number;
  delta: number | null;
  pl: number | null;
  pct: number | null;
  /**
   * `/api/daily-series` only: the YTD % at this day — the scope's daily returns of the day's
   * calendar year compounded through it, from the full history whatever the window (the
   * Rentabilidad YTD rule). Absent on liability-only scopes (one-step rule); null when no day of
   * the year has a return. The YTD amount is `perf_levels.ytd` (request `perf_levels=1`).
   */
  ytd_pct?: number | null;
  /** False on weekends/shared holidays — the detalle table dims those rows. */
  market_day?: boolean;
}

export interface DailySeriesAccountLineDto {
  account_id: number;
  name: string | null;
  /** Per-day values, index-aligned with `points`. */
  values: (number | null)[];
  /** Cumulative personal deposits through each day (aportes acum. companion line). Null past the
   * value line's trailing clip — a sold-out account's aportes end with its value line. */
  deposits_acum?: (number | null)[];
  /**
   * Per-day flow-adjusted P/L for this account alone — the day-grain twin of the monthly
   * `pl_<account_id>` bars. Σ over the lines equals the bucket point's `pl`.
   */
  pl?: (number | null)[];
}

/** Daily series for a group page or account (calendar-day grid, last point live). */
export interface DailySeriesResponse {
  unit: string;
  end_ymd: string;
  baseline: { as_of_date: string; value: number | null };
  points: DailySeriesPointDto[];
  accounts?: DailySeriesAccountLineDto[];
  /** Composition shares at day grain (per account; pie replacement). */
  proportional?: ProportionalSeriesBlockDto;
  /** Composition shares of the grouped bucket lines (when the page has bucket nodes). */
  grouped_proportional?: ProportionalSeriesBlockDto;
  /** Pasivos: the day-grain twin of the monthly `reference_coverage`. */
  reference_coverage?: ProportionalSeriesBlockDto;
  /** Pasivos: the day-grain twin of the monthly `reference_coverage_amounts`. */
  reference_coverage_amounts?: CoverageAmountsBlockDto;
  /** Pasivos: as the monthly `reference_coverage_gaps`. */
  reference_coverage_gaps?: StatementGapSpanDto[];
  /**
   * CC scopes only: the currency of the `cc_*` block — the card's billing frame for a card's own
   * page (whatever unit the series is asked in), the series' unit for a Pasivos / credit-card group
   * page. Present exactly when the block is.
   */
  cc_currency?: string;
  /**
   * CC scopes only (a card's own page, or a Pasivos / credit-card group page — summed over the
   * masters its merged monthly ledger sums): per-day owed («saldo total», `cc_currency`),
   * index-aligned with points.
   */
  cc_owed?: (number | null)[];
  /** CC scopes only: per-day plan debt («deuda en cuotas», `cc_currency`), index-aligned with points. */
  cc_installment_debt?: (number | null)[];
  /**
   * CC scopes only: future daily tail of the installment simulation (`today+1 .. plan end`,
   * `cc_currency`), so the daily historial covers the same window as its monthly/yearly forms.
   */
  cc_plan_tail?: { as_of_date: string; plan_debt: number; balance: number }[];
  /**
   * CC scopes only: one facturación bar per billing month (`cc_currency`; Σ of the members' bars, as the monthly
   * chart stacks them) on the month's latest member close (ascending; a date may lie past the
   * grid — an open month closing after the plan tail).
   */
  cc_facturacion_bars?: (CcFacturadoBarSegments & { as_of_date: string })[];
  /** CC scopes only: the days no statement of one of the scope's cards answers for; absent when there is none. */
  cc_statement_gaps?: StatementGapSpanDto[];
  /** Σ of account `deposits_acum` per day (`__group_dep_total` line). */
  deposits_acum_total?: number[];
  /**
   * Requested with `perf_levels=1`: the scope's day P/L and its running YTD / all-time levels,
   * anchored on the scope's own monthly rows so a month-end reads the same as the monthly
   * chart; index-aligned with points.
   */
  perf_levels?: { delta_total: number[]; ytd: number[]; accumulated: number[] };
  /** Agrupado lines (bucket sums keyed by the monthly grouped block's synthetic ids). */
  grouped_accounts?: DailySeriesAccountLineDto[];
  /** "Sin agrupar" bucket lines, keyed by the monthly ungrouped block's synthetic ids
   * (one nav level deeper; only emitted when they differ from `grouped_accounts`). */
  ungrouped_accounts?: DailySeriesAccountLineDto[];
  /**
   * Chart-host overlays (Pasivos «Disponible»/«Disponible total», Efectivo «Tarjeta de
   * crédito»), index-aligned with points. Values only — name/color/reference styling come
   * from the monthly block's matching `lines` entry.
   */
  reference_lines?: { dataKey: string; values: (number | null)[] }[];
  /**
   * Mirror of the monthly block's `chart_end_ymd`: set when every account line ends before
   * the grid does (all sold out). The valuation chart trims points past it so the axis stops
   * at the last visible day; `points` stay full-length for the P/L bars and detalle table.
   */
  chart_end_ymd?: string;
  /** As `TimeseriesBlock.card_debt_gaps`. */
  card_debt_gaps?: StatementGapSpanDto[];
}

/** A market's session at the request instant, for a dashboard clock. */
export type DashboardClockSession = {
  /** `unknown`: the market's calendar has no sessions on file for the days asked about (a tooltip says so). */
  state: "open" | "closed" | "unknown";
  /** The next change of state (ISO instant); null for a market that never closes or has no next edge on file. */
  next_edge_at: string | null;
  next_edge: "open" | "close" | null;
  /** The next close's local time (HH:MM, the market's zone), with `next_edge` = `close`. */
  closes_local?: string;
  /** The next open's local time (HH:MM, the market's zone), with `next_edge` = `open`. */
  opens_local?: string;
};

export type DashboardClockDto = {
  id: number;
  position: number;
  label: string;
  time_zone: string;
  market_id: string | null;
  /** The market's exchange name (a proper noun, not translated); null without a market. */
  market_label: string | null;
  shown: boolean;
  /** Null for a clock with no market. */
  session: DashboardClockSession | null;
};

/** `GET /api/dashboard/clocks` and the answer of `PUT`. */
export type DashboardClocksPayload = { clocks: DashboardClockDto[] };

/** `GET /api/markets`: the markets a clock may follow. */
export type MarketOptionDto = { id: string; label: string; time_zone: string };
export type MarketsPayload = { markets: MarketOptionDto[] };

/** `GET /api/dashboard/hero-series?unit=&days=`: net-worth daily points in the unit (days with no value left out). */
export type HeroSeriesPayload = {
  unit: string;
  days: number;
  points: { as_of_date: string; value: number }[];
};
