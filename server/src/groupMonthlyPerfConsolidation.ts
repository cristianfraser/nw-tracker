import {
  valuationSeriesMonthlyPerformance,
  mapMonthlyClosingToChartDates,
  monthEndCloseForAccountInUnit,
  patchOrInsertLiveCurrentMonthPerfRows,
  type AccountMonthlyPerformanceRow,
} from "./accountPerformance.js";
import { accountCountsTowardGroupTotals } from "./accountGroupTotals.js";
import { db } from "./db.js";
import { loadBookValuationsAsc } from "./bookValuations.js";
import {
  monthEndsBetweenInclusive,
  monthEndUtcYmd,
  monthKeyFromYmd,
} from "./calendarMonth.js";
import { anyValuationIncomplete, returnExcludedValueShare } from "./valuationIncomplete.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { pickMonthlyPerfRowsByMonth } from "./accountPeriodMetrics.js";
import { withCardDebtMarks } from "./cards/cardDebtGaps.js";
import { rollupMonthlyPerfYearly, withRunningPlTotals } from "./monthlyPerfRollup.js";
import { endChargedFlow, flowAdjustedPct, groupStartFrameFlow, periodPl, zeroCloseEps } from "./perfKernel.js";
import { monthEndCloseFromPerfRows } from "./accountPeriodMarks.js";
import { priorCalendarMonthKey } from "./periodAnchorDates.js";
import { isMovementBalanceCashCategory } from "./movementBalanceCashAccounts.js";
import { accountProfileOptional } from "./accountProfile.js";
import { netDepositFlowWindows } from "./flowsDeposits.js";
import { accountValueAt } from "./accountValue.js";
import { accountTodayValue } from "./accountTodayValue.js";
import { nodeNetsLinkedCards } from "./nodeValue.js";
import { netLinkedCreditCardFromCashConsolidated } from "./cashEqsBucketNet.js";
import { seriesAccountIdForGroupTab } from "./groupTabAccounts.js";
import { movementBoundsByAccountIds } from "./movementBounds.js";
import { cacheKeyGroupConsolidatedMonthly } from "./cacheFamilies.js";
import { buildHistoryTierValue, getAggregationCached, historyTierMemo } from "./cacheRegistry.js";
import { withAccountValuationTsCache } from "./accountPerformanceContext.js";

export type { TsUnit } from "./rates.js";
import type { TsUnit } from "./rates.js";
export type { ConsolidatedMonthlyPerfRow, GroupTabAccountRow } from "./groupPerfTypes.js";
import type { ConsolidatedMonthlyPerfRow, GroupTabAccountRow } from "./groupPerfTypes.js";

/**
 * A ledger account's close in `unit` at `asOf`: its value there (`accountValueAt`), what it held
 * converted once at its side — the current month evaluates at Chile today, framed live like the
 * dashboard row. NaN without a value or a rate.
 */
function ledgerCloseInUnit(accountId: number, unit: TsUnit): (asOf: string) => number {
  return (asOf) => accountValueAt(accountId, asOf, unit)?.value ?? Number.NaN;
}

const GROUP_TAB_VAL_TOTAL = "__group_val_total";

/** A ledger account's rows over its closed months, and the running state after them. */
type ClosedMonthRowsPrefix = {
  rows: readonly AccountMonthlyPerformanceRow[];
  prevClose: number | null;
  prevEvalAt: string | null;
};

function balanceOnlyMonthlyRowsAsc(
  accountId: number,
  categorySlug: string,
  unit: TsUnit,
  monthEndsAsc: string[],
  /**
   * Names `closeAt`'s ledger (e.g. `checking`): a close before Chile today reads no quote, so
   * it is kept in the history tier (`cacheRegistry.ts`) under this name across live ticks.
   */
  closeSource: string,
  closeAt: (asOf: string) => number,
  /**
   * Event-based month flow over `(prevEvalYmd, evalYmd]` (null prev = cumulative through the
   * first month, the builder convention): the account's merged deposit events
   * ({@link ledgerCashNetFlowBetween}), each converted at its own date's rate, so fx moves on
   * the balance held are P/L. Every caller passes it (2026-10-28): a balance − cumulative
   * interest delta re-prices the standing balance at each month-end and leaked the month's fx
   * move into the aportes column (the cuenta de ahorro's USD closed months did until then).
   */
  netFlowBetween: (prevEvalYmd: string | null, evalYmd: string) => number
): AccountMonthlyPerformanceRow[] {
  const today = chileCalendarTodayYmd();
  const closeMemo = historyTierMemo<string, number>("ledger_month_closes");
  const closeKeyPrefix = `${closeSource}|${accountId}|${unit}|`;
  // The closed months (month-end before today) read evidence only, their flows included (the
  // ledger's deposit events): their rows are kept in the history tier, so the rebuild after a
  // live tick computes the current month's row alone. Every caller's flow is the ledger's own.
  const closedCount = monthEndsAsc.findIndex((asOf) => asOf >= today);
  const closedMonthEnds = closedCount < 0 ? monthEndsAsc : monthEndsAsc.slice(0, closedCount);
  const prefixMemo = historyTierMemo<string, ClosedMonthRowsPrefix>("ledger_closed_month_rows");
  const prefixKey = `${closeKeyPrefix}${closedMonthEnds.join(",")}`;
  const outAsc: AccountMonthlyPerformanceRow[] = [];
  let prevClose: number | null = null;
  let prevEvalAt: string | null = null;

  const addMonth = (asOf: string): void => {
    // Current month: evaluate the ledger at Chile-today, never the future month-end —
    // a future-dated movement inside the month must not count until its date arrives
    // (equity MTM only counts units through today; mixing skews consolidated totals).
    const evalAt = asOf > today ? today : asOf;
    let close: number;
    if (evalAt < today) {
      const memoKey = closeKeyPrefix + evalAt;
      const memoized = closeMemo.get(memoKey);
      close = memoized ?? closeAt(evalAt);
      if (memoized === undefined) closeMemo.set(memoKey, close);
    } else {
      close = closeAt(evalAt);
    }
    if (!Number.isFinite(close)) return;
    // First month: flow = cumulative aportes at this date (vs 0) and P/L = close − that flow —
    // same convention as the equity/AFP monthly perf builder. A null first P/L dropped the
    // month's fx move on an event-based flow, so the lifetime P/L missed part of what the
    // dashboard card's value − deposits counts.
    const netFlow = netFlowBetween(prevEvalAt, evalAt);
    const nominal = periodPl({ valueStart: prevClose ?? 0, valueEnd: close, flow: netFlow, side: "asset" });

    outAsc.push({
      as_of_date: asOf,
      closing_value: close,
      prior_closing: prevClose,
      net_capital_flow: netFlow,
      stock_units_inflow: 0,
      nominal_pl: nominal,
      // The account's own month %, the valuation-series builder's rule (the account page's
      // «Detalle por mes» reads it; the group consolidation computes its own from the sums).
      pct_month: flowAdjustedPct(nominal, prevClose, netFlow, close, unit),
      ytd_nominal_pl: null,
      cumulative_nominal_pl: null,
      unit,
    });
    prevClose = close;
    prevEvalAt = evalAt;
  };

  let prefix = prefixMemo.get(prefixKey);
  if (!prefix) {
    prefix = buildHistoryTierValue("ledger closed-month rows", () => {
      for (const asOf of closedMonthEnds) addMonth(asOf);
      return { rows: [...outAsc], prevClose, prevEvalAt };
    });
    prefixMemo.set(prefixKey, prefix);
  } else {
    outAsc.push(...prefix.rows);
    prevClose = prefix.prevClose;
    prevEvalAt = prefix.prevEvalAt;
  }
  for (const asOf of monthEndsAsc.slice(closedMonthEnds.length)) addMonth(asOf);
  const withTotals = withRunningPlTotals(outAsc);

  if (isMovementBalanceCashCategory(categorySlug)) {
    return patchOrInsertLiveCurrentMonthPerfRows(accountId, categorySlug, withTotals, unit, () =>
      accountTodayValue(accountId)
    );
  }

  return withTotals;
}

/**
 * Month flow of a ledger cash account (USD cash since 2026-08-04; CLP cash and checking since
 * 2026-09-27): its merged deposit events in `(prevEvalYmd, evalYmd]`, each at its own date's
 * rate (`flowEventInUnit`, UF included) — the events the dashboard card's deposits, the daily
 * series and the aportes line read. A month with no events reads 0; fx moves on the balance held
 * are P/L.
 */
function ledgerCashNetFlowBetween(
  accountId: number,
  unit: TsUnit
): (prevEvalYmd: string | null, evalYmd: string) => number {
  const windowFlow = netDepositFlowWindows(accountId, unit);
  return (prevEvalYmd, evalYmd) => windowFlow(prevEvalYmd ?? "0000-01-01", evalYmd);
}

function foreignCashMonthlyPerfRows(
  accountId: number,
  categorySlug: string,
  unit: TsUnit
): AccountMonthlyPerformanceRow[] {
  const bounds = movementBoundsByAccountIds([accountId]).get(accountId);
  if (!bounds?.min_d || !bounds.max_d) return [];

  const today = chileCalendarTodayYmd();
  const maxD = bounds.max_d > today ? bounds.max_d : today;
  const monthEndsAsc = monthEndsBetweenInclusive(bounds.min_d, maxD);
  const asc = balanceOnlyMonthlyRowsAsc(
    accountId,
    categorySlug,
    unit,
    monthEndsAsc,
    "foreign_cash",
    // Its value in the unit: its ledger balance in its own currency, converted once from it.
    ledgerCloseInUnit(accountId, unit),
    ledgerCashNetFlowBetween(accountId, unit)
  );
  return [...asc].reverse();
}

function clpCashMonthlyPerfRows(
  accountId: number,
  categorySlug: string,
  unit: TsUnit
): AccountMonthlyPerformanceRow[] {
  const bounds = movementBoundsByAccountIds([accountId]).get(accountId);
  if (!bounds?.min_d || !bounds.max_d) return [];

  const today = chileCalendarTodayYmd();
  const maxD = bounds.max_d > today ? bounds.max_d : today;
  const monthEndsAsc = monthEndsBetweenInclusive(bounds.min_d, maxD);
  const asc = balanceOnlyMonthlyRowsAsc(
    accountId,
    categorySlug,
    unit,
    monthEndsAsc,
    "clp_cash",
    ledgerCloseInUnit(accountId, unit),
    ledgerCashNetFlowBetween(accountId, unit)
  );
  return [...asc].reverse();
}

function movementBalanceMonthlyPerfRows(
  accountId: number,
  categorySlug: string,
  unit: TsUnit
): AccountMonthlyPerformanceRow[] {
  const bounds = movementBoundsByAccountIds([accountId]).get(accountId);
  if (!bounds?.min_d || !bounds.max_d) return [];

  const today = chileCalendarTodayYmd();
  const maxD = bounds.max_d > today ? bounds.max_d : today;
  const monthEndsAsc = monthEndsBetweenInclusive(bounds.min_d, maxD);
  const asc = balanceOnlyMonthlyRowsAsc(
    accountId,
    categorySlug,
    unit,
    monthEndsAsc,
    "checking",
    ledgerCloseInUnit(accountId, unit),
    ledgerCashNetFlowBetween(accountId, unit)
  );
  return [...asc].reverse();
}

function bookValuationMonthlyPerfRows(
  accountId: number,
  categorySlug: string,
  unit: TsUnit
): AccountMonthlyPerformanceRow[] {
  const bookAsc = loadBookValuationsAsc(accountId);
  if (!bookAsc.length) return [];

  const monthEndsAsc = bookAsc.map((r) => r.as_of_date);
  // Month-precision dated (`monthPrecisionAccountKinds.ts`): movements sit on conventional
  // month-ends, the same days as the book rows, so each `(prev month-end, month-end]` window
  // takes its month's deposit exactly once.
  const asc = balanceOnlyMonthlyRowsAsc(
    accountId,
    categorySlug,
    unit,
    monthEndsAsc,
    "book",
    // Each book row's own date: the stored mark itself, no flow carry.
    ledgerCloseInUnit(accountId, unit),
    ledgerCashNetFlowBetween(accountId, unit)
  );

  const patched = patchOrInsertLiveCurrentMonthPerfRows(accountId, categorySlug, asc, unit, () => {
    const live = accountTodayValue(accountId);
    return live ?? bookAsc[bookAsc.length - 1]!.value_clp;
  });

  return [...patched].reverse();
}

/**
 * An account's monthly performance rows in `unit` — THE per-account series behind every group
 * table (consolidation) and every dashboard card row (`accountPeriodMetricsFromMonthlyRows`):
 * the valuation-series performance for invested accounts, the ledger-balance walks for cash
 * (checking, USD / CLP cash, cuenta de ahorro). A new reader of an account's month P/L takes
 * these rows; it does not re-derive them.
 */
export function monthlyPerfRowsForAccount(
  accountId: number,
  bucketSlug: string,
  unit: TsUnit = "clp"
): AccountMonthlyPerformanceRow[] {
  return returnViewOfMonthlyRows(accountId, monthlyPerfRowsBuilt(accountId, bucketSlug, unit), unit);
}

/**
 * The rows of an account whose valuation is incomplete, as a return counts them
 * (`valuationIncomplete.ts`). Their flows already leave out the excluded part (the display deposit
 * events), so each month's P/L is the builder's less the excluded part's change in value, its % is
 * over the values a return counts, and the row states what its closing value leaves out. An
 * account left out whole has no P/L and no %.
 */
function returnViewOfMonthlyRows(
  accountId: number,
  rowsDesc: AccountMonthlyPerformanceRow[],
  unit: TsUnit
): AccountMonthlyPerformanceRow[] {
  if (rowsDesc.length === 0 || !anyValuationIncomplete([accountId])) return rowsDesc;
  const today = chileCalendarTodayYmd();
  let prevExcluded = 0;
  let prevShare = 0;
  const asc = [...rowsDesc].reverse().map((row): AccountMonthlyPerformanceRow => {
    const share = returnExcludedValueShare(accountId, row.as_of_date > today ? today : row.as_of_date);
    const excluded = row.closing_value * share;
    // Nothing counted before the shares left out: the running month's first row states a prior close of 0, a closed one's none.
    const startsEmpty = Math.abs(row.prior_closing ?? 0) <= zeroCloseEps(unit) && Math.abs(row.net_capital_flow) <= zeroCloseEps(unit);
    const whole = share >= 1 && (prevShare >= 1 || startsEmpty);
    const nominal = whole || row.nominal_pl == null ? null : row.nominal_pl - (excluded - prevExcluded);
    const prior = row.prior_closing == null ? null : row.prior_closing - prevExcluded;
    const out: AccountMonthlyPerformanceRow = {
      ...row,
      nominal_pl: nominal,
      pct_month: flowAdjustedPct(nominal, prior, row.net_capital_flow, row.closing_value - excluded, unit),
      ...(excluded !== 0 ? { return_excluded_value: excluded } : {}),
    };
    prevExcluded = excluded;
    prevShare = share;
    return out;
  });
  return withRunningPlTotals(asc).reverse();
}

function monthlyPerfRowsBuilt(accountId: number, bucketSlug: string, unit: TsUnit): AccountMonthlyPerformanceRow[] {
  // The builder is the profile's (`perf`): the ledger walks per ledger, the cuenta de ahorro's book
  // valuations, the valuation series for everything else.
  const profile = accountProfileOptional(accountId);
  if (profile?.perf === "ledger_cash") {
    if (profile.quantity.kind === "checking_ledger") return movementBalanceMonthlyPerfRows(accountId, bucketSlug, unit);
    if (profile.quantity.kind === "foreign_ledger") return foreignCashMonthlyPerfRows(accountId, bucketSlug, unit);
    return clpCashMonthlyPerfRows(accountId, bucketSlug, unit);
  }
  if (profile?.perf === "book_valuation") return bookValuationMonthlyPerfRows(accountId, bucketSlug, unit);
  const perf = valuationSeriesMonthlyPerformance(accountId, unit);
  return perf?.monthly ?? [];
}

/**
 * {@link monthlyPerfRowsForAccount} for a caller holding only the account id (the account page,
 * `GET /api/accounts/:id/performance-monthly`, the export, the benchmark row, tail-inactive
 * detection): looks the leaf bucket up and returns the same rows. Null when the account does
 * not exist.
 */
export function monthlyPerfForAccountId(
  accountId: number,
  unit: TsUnit = "clp"
): {
  account_id: number;
  bucket_slug: string;
  monthly: AccountMonthlyPerformanceRow[];
  /** The «Detalle por año» rows: `monthly` rolled up by year (`rollupMonthlyPerfYearly`). */
  yearly: AccountMonthlyPerformanceRow[];
} | null {
  const row = db
    .prepare(
      `SELECT g.slug AS bucket_slug
       FROM accounts a
       INNER JOIN asset_groups g ON g.id = a.asset_group_id
       WHERE a.id = ?`
    )
    .get(accountId) as { bucket_slug: string } | undefined;
  if (!row) return null;
  const monthly = monthlyPerfRowsForAccount(accountId, row.bucket_slug, unit);
  return {
    account_id: accountId,
    bucket_slug: row.bucket_slug,
    monthly: withCardDebtMarks(monthly, [accountId]),
    yearly: withCardDebtMarks(rollupMonthlyPerfYearly(monthly), [accountId], { monthly }),
  };
}

export function consolidateGroupMonthlyPerf(
  byAccount: readonly {
    account_id: number;
    bucket_slug: string;
    monthly: readonly AccountMonthlyPerformanceRow[];
    notes?: string | null;
    import_key?: string | null;
    name?: string | null;
  }[],
  unit: TsUnit = "clp"
): ConsolidatedMonthlyPerfRow[] {
  const today = chileCalendarTodayYmd();
  const currentMk = monthKeyFromYmd(today);

  // One picked row per account per month — the same rows `accountPeriodMetricsFromMonthlyRows`
  // sums for the dashboard cards, so a card and this table cannot drift.
  const latestByAccountMonth = new Map<string, AccountMonthlyPerformanceRow>();
  for (const acct of byAccount) {
    for (const [mk, row] of pickMonthlyPerfRowsByMonth(acct.monthly)) {
      latestByAccountMonth.set(`${acct.account_id}:${mk}`, row);
    }
  }

  const monthBuckets = new Map<string, ConsolidatedMonthlyPerfRow>();
  // Each month's close as a return counts it (`valuationIncomplete.ts`), summed member by member, and the months where it differs.
  const returnClosing = new Map<string, number>();
  const returnDiffers = new Set<string>();
  for (const row of latestByAccountMonth.values()) {
    const mk = monthKeyFromYmd(row.as_of_date);
    const bucket =
      monthBuckets.get(mk) ??
      ({
        as_of_date: mk === currentMk ? today : row.as_of_date,
        closing_value: 0,
        prior_closing: null as number | null,
        net_capital_flow: 0,
        stock_units_inflow: 0,
        nominal_pl: null as number | null,
        pct_month: null,
        ytd_nominal_pl: null,
        cumulative_nominal_pl: null,
        end_charged_flow: 0,
      } satisfies ConsolidatedMonthlyPerfRow);

    if (mk !== currentMk) {
      bucket.as_of_date =
        bucket.as_of_date >= row.as_of_date ? bucket.as_of_date : row.as_of_date;
    }
    bucket.closing_value += row.closing_value;
    bucket.net_capital_flow += row.net_capital_flow;
    bucket.stock_units_inflow += row.stock_units_inflow;
    const returnClose = row.closing_value - (row.return_excluded_value ?? 0);
    returnClosing.set(mk, (returnClosing.get(mk) ?? 0) + returnClose);
    if (row.return_excluded_value !== undefined) returnDiffers.add(mk);
    bucket.end_charged_flow += endChargedFlow(row.net_capital_flow, returnClose, unit);
    if (row.nominal_pl != null && Number.isFinite(row.nominal_pl)) {
      bucket.nominal_pl = (bucket.nominal_pl ?? 0) + row.nominal_pl;
    }
    monthBuckets.set(mk, bucket);
  }

  for (const [mk, bucket] of monthBuckets) {
    const priorMk = priorCalendarMonthKey(mk);
    let sumPrior = 0;
    let anyPrior = false;
    let returnPrior = 0;
    let priorDiffers = false;
    for (const acct of byAccount) {
      let priorClose = monthEndCloseForAccountInUnit(
        acct.account_id,
        acct.bucket_slug,
        acct.monthly,
        priorMk,
        unit
      );
      if (priorClose == null) {
        priorClose = monthEndCloseFromPerfRows(acct.monthly, priorMk);
      }
      if (priorClose == null) {
        const row = latestByAccountMonth.get(`${acct.account_id}:${mk}`);
        priorClose = row?.prior_closing ?? null;
      }
      if (priorClose != null && Number.isFinite(priorClose)) {
        sumPrior += priorClose;
        anyPrior = true;
        // Less what a return leaves out of that close (`valuationIncomplete.ts`), at the prior month's end.
        const share = returnExcludedValueShare(acct.account_id, monthEndUtcYmd(priorMk));
        returnPrior += share === 0 ? priorClose : share >= 1 ? 0 : priorClose * (1 - share);
        if (share !== 0) priorDiffers = true;
      }
    }
    bucket.prior_closing = anyPrior ? sumPrior : null;
    if (anyPrior && priorDiffers) bucket.return_prior_closing = returnPrior;
    if (returnDiffers.has(mk)) bucket.return_closing_value = returnClosing.get(mk) ?? 0;
  }

  const asc = [...monthBuckets.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, bucket]) => {
      const prior = bucket.prior_closing;
      const net = bucket.net_capital_flow;
      /** Σ per-account picked nominal_pl — the group P/L chart's `delta_total` reads this row (`groupMonthlyPlSeries.ts`). */
      const nominal = bucket.nominal_pl;
      const pct = flowAdjustedPct(
        nominal,
        prior == null ? null : (bucket.return_prior_closing ?? prior),
        groupStartFrameFlow(net, bucket.end_charged_flow),
        bucket.return_closing_value ?? bucket.closing_value,
        unit
      );
      return { ...bucket, nominal_pl: nominal, pct_month: pct };
    });

  return withRunningPlTotals(asc).reverse();
}

export function consolidatedClosingRawByDate(
  rows: readonly ConsolidatedMonthlyPerfRow[]
): Map<string, number> {
  const out = new Map<string, number>();
  for (const row of rows) {
    if (Number.isFinite(row.closing_value)) {
      out.set(row.as_of_date, row.closing_value);
    }
  }
  return out;
}

function buildConsolidationPayloads(
  rows: readonly GroupTabAccountRow[],
  groupSlug: string,
  unit: TsUnit
): {
  account_id: number;
  name: string;
  bucket_slug: string;
  notes: string | null;
  /** Account identity for the month-end marks (a Fintual certificate account is valued by it). */
  import_key: string | null;
  monthly: AccountMonthlyPerformanceRow[];
}[] {
  const account_monthly: {
    account_id: number;
    name: string;
    bucket_slug: string;
    notes: string | null;
    import_key: string | null;
    monthly: AccountMonthlyPerformanceRow[];
  }[] = [];

  for (const r of rows) {
    if (r.exclude_from_group_totals === 1) continue;
    const seriesId = seriesAccountIdForGroupTab(r, groupSlug);
    if (!accountCountsTowardGroupTotals(seriesId)) continue;
    const monthly = monthlyPerfRowsForAccount(seriesId, r.bucket_slug, unit);
    if (!monthly.length) continue;
    account_monthly.push({
      account_id: seriesId,
      name: r.name,
      bucket_slug: r.bucket_slug,
      notes: r.notes ?? null,
      import_key: r.import_key ?? null,
      monthly,
    });
  }
  return account_monthly;
}

/** Consolidated detalle por mes rows for accounts in a group tab. */
export function getGroupConsolidatedMonthlyPerfForRows(
  rows: readonly GroupTabAccountRow[],
  groupSlug: string,
  unit: TsUnit = "clp"
): ConsolidatedMonthlyPerfRow[] {
  return withAccountValuationTsCache(() =>
    getGroupConsolidatedMonthlyPerfForRowsInner(rows, groupSlug, unit)
  );
}

function getGroupConsolidatedMonthlyPerfForRowsInner(
  rows: readonly GroupTabAccountRow[],
  groupSlug: string,
  unit: TsUnit = "clp"
): ConsolidatedMonthlyPerfRow[] {
  // Consolidation result depends on the exact `rows` set (accounts + their bucket slugs).
  // Cache key must include a stable fingerprint of inputs to avoid cross-tab collisions
  // (e.g. brokerage_mutual_funds vs brokerage_acciones).
  const rowsKey = rows.map((r) => `${r.account_id}:${r.bucket_slug}`).join("|");
  const key = `${cacheKeyGroupConsolidatedMonthly(groupSlug, unit)}|${rowsKey}`;
  return getAggregationCached(key, () => buildGroupConsolidatedMonthlyPerfUncached(rows, groupSlug, unit));
}

function buildGroupConsolidatedMonthlyPerfUncached(
  rows: readonly GroupTabAccountRow[],
  groupSlug: string,
  unit: TsUnit
): ConsolidatedMonthlyPerfRow[] {
  const consolidated = groupConsolidatedMonthlyRaw(rows, groupSlug, unit);
  if (nodeNetsLinkedCards(groupSlug)) {
    return netLinkedCreditCardFromCashConsolidated(consolidated, unit);
  }
  return consolidated;
}

/**
 * The group's consolidation of its accounts' monthly rows, before any cash netting: one build per
 * (group, unit, account set), cached under the group's consolidation key so the same
 * invalidations drop it, and shared by the group endpoints (valuation, tables, monthly
 * performance, detalle por mes) and the netted figures above. Built afresh inside a transaction.
 */
export function groupConsolidatedMonthlyRaw(
  rows: readonly GroupTabAccountRow[],
  groupSlug: string,
  unit: TsUnit
): ConsolidatedMonthlyPerfRow[] {
  // The payloads go in whole: the month-end marks need each account's `import_key` (a Fintual
  // certificate account has no mark without it, and its prior close fell back to perf rows
  // already in `unit`, which the USD path then divided by fx a second time).
  const build = () => consolidateGroupMonthlyPerf(buildConsolidationPayloads(rows, groupSlug, unit), unit);
  const rowsKey = rows.map((r) => `${r.account_id}:${r.bucket_slug}`).join("|");
  return getAggregationCached(`${cacheKeyGroupConsolidatedMonthly(groupSlug, unit)}|raw|${rowsKey}`, () =>
    withAccountValuationTsCache(build)
  );
}

export function getGroupConsolidationAccountMonthly(
  rows: readonly GroupTabAccountRow[],
  groupSlug: string,
  unit: TsUnit = "clp"
): ReturnType<typeof buildConsolidationPayloads> {
  return buildConsolidationPayloads(rows, groupSlug, unit);
}

type GroupTabValuationBlock = {
  accounts: { account_id: number; dataKey: string; exclude_from_group_totals?: boolean }[];
  points: Record<string, string | number | null>[];
  lines?: { dataKey: string }[];
};

/** Replace `__group_val_total` with consolidated month cierre (same as detalle / overview). */
export function applyConsolidatedTotalToGroupTabBlock(
  block: GroupTabValuationBlock,
  consolidated: readonly ConsolidatedMonthlyPerfRow[]
): GroupTabValuationBlock {
  if (!block.points.length || !consolidated.length) return block;

  const raw = consolidatedClosingRawByDate(consolidated);
  const datesAsc = block.points.map((p) => String(p.as_of_date));
  const byChartDate = mapMonthlyClosingToChartDates(raw, datesAsc);

  const points = block.points.map((row) => {
    const d = String(row.as_of_date);
    const total = byChartDate.get(d);
    return {
      ...row,
      [GROUP_TAB_VAL_TOTAL]:
        total != null && Number.isFinite(total) ? total : row[GROUP_TAB_VAL_TOTAL] ?? null,
    };
  });

  return { ...block, points };
}
