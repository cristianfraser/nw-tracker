/**
 * The live-tick parity cases (`liveTick*.test.ts`, split into several files so they run on
 * separate forks): a live-quote tick, or a dated change, keeps the history tier
 * (`aggregationCache.ts`: past-day marks, deposit timelines, ledger closes, fx rows by day) and
 * rebuilds only what it reaches on top of it. Whatever the rebuild serves must be byte-identical
 * to a rebuild from an empty cache at the same instant.
 *
 * Nothing here holds state: the test files share one module graph per fork, so each file calls
 * `installLiveTickCleanup()` at its top level, which snapshots the tables it writes when the file
 * is collected and puts them back after it.
 */
import { afterAll, vi } from "vitest";
import {
  aggregationCacheKeysForTest,
  clearAggregationCache,
  ensureCacheFresh,
  historyTierEntryCountForTest,
  invalidateMarketDataAggregations,
} from "../cacheRegistry.js";
import type { LiveQuoteMoves } from "../cacheDependencies.js";
import { chileCalendarAddDays, chileCalendarTodayYmd, dateAtTimeZoneWallClock } from "../chileDate.js";
import { buildDashboardPageBundle } from "../dashboardPageBundle.js";
import { getDashboardOverviewDaily } from "../dashboardOverviewDaily.js";
import { db } from "../db.js";
import { equityMarketKind, marketQuoteCurrency } from "../equityQuote.js";
import { buildFlowsOverviewPayload } from "../flowsOverview.js";
import { cachedExpensesSpentPayload } from "../flowsExpensesSpent.js";
import {
  cachedFlowsExpenseLinesList,
  cachedFlowsExpensesFinancingCandidates,
  cachedFlowsExpensesSummary,
} from "../flowsExpenseLineLists.js";
import { getGroupConsolidatedMonthlyRows } from "../groupConsolidatedTables.js";
import { resolveGroupDailySeries } from "../groupDailySeries.js";
import { monthlyPerfForAccountId } from "../groupMonthlyPerfConsolidation.js";
import { LIVE_FX_SYMBOL } from "../liveMarketQuotesConfig.js";
import { insertLiveMarketQuote } from "../liveMarketQuotesDb.js";
import { isChileBusinessDay } from "../marketHolidays.js";
import { warmRentabilidadDailySeries } from "../rentabilidadDailyWarm.js";
import { removeAccountPlacement } from "../accountPlacement.js";
import { creditCardGroupLedgerResponse } from "../creditCardGroupLedger.js";
import { creditCardInstallmentsResponse } from "../creditCardInstallments.js";
import { listCreditCardMasterAccountIds } from "../creditCardTree.js";
import { getGroupValuationTimeseries } from "../valuationTimeseries.js";
import { snapshotTables } from "./snapshotTables.js";
import { NYSE, isMarketTradingDay } from "../marketSession.js";

/** The note on movements a dated-change case writes. */
export const TRIM_NOTE = "vitest:history-trim";
/** The import key of the coin account the coin-only tick creates. */
export const COIN_IMPORT_KEY = "vitest:live-tick|btc";

/** Snapshot the tables the cases write now (collection time) and restore them after the file. */
export function installLiveTickCleanup(): void {
  const restoreTables = snapshotTables(["live_market_quotes", "equity_daily", "fx_daily", "fx_daily_bid_ask", "mark_input_changes"]);
  afterAll(() => {
    // Never snapshot `accounts`: restoring it deletes every account, which cascades through their rows.
    const coin = db.prepare(`SELECT id FROM accounts WHERE import_key = ?`).get(COIN_IMPORT_KEY) as { id: number } | undefined;
    if (coin) {
      db.prepare(`DELETE FROM movements WHERE account_id = ?`).run(coin.id);
      removeAccountPlacement(coin.id);
      db.prepare(`DELETE FROM accounts WHERE id = ?`).run(coin.id);
    }
    db.prepare(`DELETE FROM movements WHERE note = ?`).run(TRIM_NOTE);
    restoreTables();
    vi.useRealTimers();
    clearAggregationCache();
  });
}


/** The latest day both markets traded, at 14:00 New York: NYSE, the Bolsa and the fx day open. */
export function tradingAfternoon(): Date {
  let d = chileCalendarTodayYmd();
  while (!isMarketTradingDay(NYSE, d) || !isChileBusinessDay(d)) d = chileCalendarAddDays(d, -1);
  return dateAtTimeZoneWallClock(d, 14, 0, "America/New_York");
}

/**
 * A poll's writes: every ticker at `factor(ticker)` × its last close, the fx row at `fxFactor` ×.
 * Returns the tickers whose quote it moved.
 */
export function writeQuotes(at: Date, factor: number | ((ticker: string) => number), fxFactor: number): Set<string> {
  const factorOf = typeof factor === "number" ? () => factor : factor;
  const moved = new Set<string>();
  const ymd = at.toISOString().slice(0, 10);
  const chileYmd = chileCalendarTodayYmd();
  const tickers = (
    db.prepare(`SELECT DISTINCT ticker FROM equity_daily WHERE currency IS NOT NULL`).all() as { ticker: string }[]
  ).map((r) => r.ticker);
  for (const ticker of tickers) {
    const last = db
      .prepare(`SELECT close FROM equity_daily WHERE ticker = ? AND trade_date < ? ORDER BY trade_date DESC LIMIT 1`)
      .get(ticker, chileYmd) as { close: number } | undefined;
    if (!last) continue;
    const kind = equityMarketKind(ticker);
    if (factorOf(ticker) !== 1) moved.add(ticker.toUpperCase());
    insertLiveMarketQuote({
      symbol: ticker.toUpperCase(),
      kind: "equity",
      value: last.close * factorOf(ticker),
      currency: marketQuoteCurrency(ticker),
      session_ymd: kind === "crypto24" ? ymd : chileYmd,
      previous_value: last.close,
      fetched_at: at.toISOString(),
    });
  }
  const fx = db
    .prepare(`SELECT clp_per_usd FROM fx_daily WHERE date < ? ORDER BY date DESC LIMIT 1`)
    .get(chileYmd) as { clp_per_usd: number };
  insertLiveMarketQuote({
    symbol: LIVE_FX_SYMBOL,
    kind: "fx",
    value: fx.clp_per_usd * fxFactor,
    currency: null,
    session_ymd: chileYmd,
    previous_value: fx.clp_per_usd,
    fetched_at: at.toISOString(),
  });
  return moved;
}

export async function snapshotPayloads(): Promise<Map<string, string>> {
  const groups = (db.prepare(`SELECT slug FROM portfolio_groups ORDER BY id`).all() as { slug: string }[]).map(
    (r) => r.slug
  );
  const accountIds = (db.prepare(`SELECT id FROM accounts ORDER BY id`).all() as { id: number }[]).map((r) => r.id);
  const out = new Map<string, string>();
  await warmRentabilidadDailySeries();
  for (const unit of ["clp", "usd"] as const) {
    out.set(`bundle|${unit}`, JSON.stringify(await buildDashboardPageBundle(unit)));
    out.set(`flows|${unit}`, JSON.stringify(buildFlowsOverviewPayload(unit, "split", null)));
    out.set(`spent|${unit}`, JSON.stringify(cachedExpensesSpentPayload({ unit: unit, mode: "split", level: "category", excludedBigGroups: new Set(), includePreTax: false }, "1y")));
    out.set(`overview_daily|${unit}`, JSON.stringify(getDashboardOverviewDaily(unit, 0)));
    for (const slug of groups) {
      out.set(`daily|${slug}|${unit}`, JSON.stringify(resolveGroupDailySeries(slug, unit, 0)));
      out.set(`consolidated|${slug}|${unit}`, JSON.stringify(getGroupConsolidatedMonthlyRows(slug, unit)));
      out.set(
        `valuation_ts|${slug}|${unit}`,
        JSON.stringify(getGroupValuationTimeseries(slug, unit, undefined, { groupedBlocks: true }))
      );
    }
    for (const id of accountIds) out.set(`monthly_perf|${id}|${unit}`, JSON.stringify(monthlyPerfForAccountId(id, unit)));
  }
  // The card ledgers price an unpaid facturación's dollars at the live rate.
  for (const id of listCreditCardMasterAccountIds()) out.set(`cc_ledger|${id}`, JSON.stringify(creditCardInstallmentsResponse(id)));
  out.set("cc_ledger|liabilities", JSON.stringify(creditCardGroupLedgerResponse("liabilities", "clp")));
  // Synthetic (negative) line ids are numbered per build; the lines are the comparison.
  out.set(
    "expenses",
    JSON.stringify({
      summary: cachedFlowsExpensesSummary("clp"),
      uncategorized: cachedFlowsExpenseLinesList("clp", { kind: "uncategorized", include_pre_tax: false }),
      deposit_matched: cachedFlowsExpenseLinesList("clp", { kind: "deposit_matched", include_pre_tax: true }),
      financing: cachedFlowsExpensesFinancingCandidates("clp"),
    }).replace(/"statement_line_id":-\d+/g, "~")
  );
  return out;
}

/**
 * Rebuild after a tick (quotes a minute later at the given factors) incrementally and from an
 * empty cache; returns the keys whose payloads differ, and whether the tick moved the bundles.
 */
export async function tickParity(
  equityFactor: number | ((ticker: string) => number),
  fxFactor: number,
  opts: { scoped?: boolean; extraMovedTickers?: string[] } = {}
): Promise<{ differing: string[]; moved: boolean; keptKeys: string[] }> {
  const t0 = tradingAfternoon();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(t0);
  // The session is live: no close stored for it yet (the synthetic DB carries bars through its
  // generation day), so the live quotes price today.
  const day = chileCalendarTodayYmd();
  db.prepare(`DELETE FROM equity_daily WHERE trade_date >= ?`).run(day);
  db.prepare(`DELETE FROM fx_daily WHERE date >= ?`).run(day);
  db.prepare(`DELETE FROM live_market_quotes`).run();
  clearAggregationCache();
  writeQuotes(t0, 1, 1);
  const before = await snapshotPayloads();

  // The tick: new quotes a minute later, then the poll's own invalidation.
  const t1 = new Date(t0.getTime() + 60_000);
  vi.setSystemTime(t1);
  const movedTickers = writeQuotes(t1, equityFactor, fxFactor);
  for (const t of opts.extraMovedTickers ?? []) movedTickers.add(t);
  const moves: LiveQuoteMoves | undefined = opts.scoped ? { tickers: movedTickers, fx: new Set(fxFactor !== 1 ? ["USD_CLP"] : []) } : undefined;
  const cachedBefore = new Set(aggregationCacheKeysForTest());
  invalidateMarketDataAggregations("live_tail", moves);
  const keptKeys = aggregationCacheKeysForTest().filter((k) => cachedBefore.has(k));
  const incremental = await snapshotPayloads();

  clearAggregationCache();
  const full = await snapshotPayloads();
  vi.useRealTimers();
  return {
    differing: [...full.keys()].filter((k) => incremental.get(k) !== full.get(k)),
    keptKeys,
    moved:
      incremental.get("bundle|clp") !== before.get("bundle|clp") &&
      incremental.get("bundle|usd") !== before.get("bundle|usd"),
  };
}

/**
 * A dated change (a close, a rate, a movement, the day turning) trims the history tier from its
 * date instead of dropping it: what the rebuild serves on top of the kept history must be
 * byte-identical to a rebuild from an empty cache.
 */
export async function changeParity(
  change: (today: string) => void,
  opts: { advanceDays?: number } = {}
): Promise<{
  differing: string[];
  keptHistoryEntries: number;
  keptClosedMonthRows: number;
  startDay: string;
  keptKeys: string[];
  moved: string[];
}> {
  const t0 = tradingAfternoon();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(t0);
  const day = chileCalendarTodayYmd();
  db.prepare(`DELETE FROM equity_daily WHERE trade_date >= ?`).run(day);
  db.prepare(`DELETE FROM fx_daily WHERE date >= ?`).run(day);
  db.prepare(`DELETE FROM live_market_quotes`).run();
  clearAggregationCache();
  writeQuotes(t0, 1, 1);
  const before = await snapshotPayloads();
  const cachedBefore = new Set(aggregationCacheKeysForTest());

  if (opts.advanceDays) vi.setSystemTime(new Date(t0.getTime() + opts.advanceDays * 86_400_000));
  change(day);
  // What survived the change (the freshness check applies the change log and the day change).
  ensureCacheFresh();
  const keptHistoryEntries = historyTierEntryCountForTest();
  const keptClosedMonthRows = historyTierEntryCountForTest("valuation_closed_month_perf_rows");
  const keptKeys = aggregationCacheKeysForTest().filter((k) => cachedBefore.has(k));
  const incremental = await snapshotPayloads();

  clearAggregationCache();
  const full = await snapshotPayloads();
  vi.useRealTimers();
  return {
    differing: [...full.keys()].filter((k) => incremental.get(k) !== full.get(k)),
    keptHistoryEntries,
    keptClosedMonthRows,
    startDay: day,
    keptKeys,
    // The payloads the change moved (a case whose change reaches no payload proves nothing).
    moved: [...full.keys()].filter((k) => before.get(k) !== full.get(k)),
  };
}
