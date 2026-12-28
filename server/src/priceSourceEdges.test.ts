import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { accountValueAt } from "./accountValue.js";
import { placeAccount, removeAccountPlacement } from "./accountPlacement.js";
import { clearAggregationCache } from "./cacheRegistry.js";
import { chileCalendarTodayYmd, chileWallClockAt, dateAtTimeZoneWallClock } from "./chileDate.js";
import { forgetNextClockMoveForTest, runDueClockMoves } from "./clockMoves.js";
import { buildDashboardAccountRow } from "./dashboardAccounts.js";
import { buildDashboardPagePayload } from "./dashboardPagePayload.js";
import { db } from "./db.js";
import { insertLiveMarketQuote, liveQuoteExpiries } from "./liveMarketQuotesDb.js";
import { liveQuotesMaxAgeMs } from "./liveMarketQuotesConfig.js";
import { setLiveQuoteExpiriesHandledUntilForTest } from "./liveQuoteExpiry.js";
import { setSessionEdgesHandledUntilForTest } from "./marketSessionEdges.js";
import { marketLocalInstant, marketSessionTimes, priorMarketSessionYmd, requireMarket, type MarketId } from "./marketSession.js";
import { deleteMovements, insertMovement } from "./movementWrites.js";
import type { NavValueMapNodeDto } from "./navValueMap.js";
import { declareTestInstrument } from "./test/instrumentFixtures.js";
import { snapshotTables } from "./test/snapshotTables.js";
import { APP_EVIDENCE } from "./flows/movementEvidence.js";

/**
 * Which stored row is a price today turns with the clock and no write. A cached account row must
 * follow it, or the value map refuses the bucket card built beside it (2026-12-22).
 */
const restoreTables = snapshotTables(["live_market_quotes", "fx_daily", "mark_input_changes"]);

const PREFIX = "VITESTEDGE";
const NOTE = "vitest-price-edges";
const UNITS = 1_000;
/** The stored bar before a case's day, and the day's own prints. */
const PRIOR = 100;
const LIVE = 110;
const BAR = 120;

const INSTRUMENTS = {
  santiago: { ticker: `${PREFIX}.SN`, quote: "clp" },
  nyse: { ticker: `${PREFIX}US`, quote: "usd" },
  tokyo: { ticker: `${PREFIX}.T`, quote: "usd" },
  hong_kong: { ticker: `${PREFIX}.HK`, quote: "usd" },
} as const;
type Market = keyof typeof INSTRUMENTS & MarketId;
const MARKETS = Object.keys(INSTRUMENTS) as Market[];

const accountByMarket = new Map<Market, number>();
/** The real clock, read before the file fakes it: each case's day is searched from here, not from where the last one left. */
const loadedAtMs = Date.now();
const daysBack = (days: number) => new Date(loadedAtMs - days * 86_400_000).toISOString().slice(0, 10);
/** When every account bought its units. */
const bought = daysBack(600);

const plus = (d: Date, minutes: number) => new Date(d.getTime() + minutes * 60_000);

/**
 * The newest trading day of `market`, a month or more back, whose `instants` all fall on one Chile
 * day (else the day rollover drops the rows and the case proves nothing).
 */
function sessionDay(market: Market, instants: (ymd: string) => Date[] | null): string {
  for (let back = 30; back < 500; back++) {
    const ymd = daysBack(back);
    if (marketSessionTimes(market, ymd) == null) continue;
    const at = instants(ymd);
    if (at != null && new Set(at.map((d) => chileWallClockAt(d).ymd)).size === 1) return ymd;
  }
  throw new Error(`no ${market} session found for the case`);
}

/** Start at `d` with an empty cache, no live quote and every earlier move done. */
function startAt(d: Date): void {
  vi.setSystemTime(d);
  clearAggregationCache();
  setSessionEdgesHandledUntilForTest(d.getTime());
  setLiveQuoteExpiriesHandledUntilForTest(d.getTime());
  forgetNextClockMoveForTest();
  runDueClockMoves(d);
}

/** The clock reaches `d` and a request comes in: what no timer has run yet runs first. */
function requestAt(d: Date): void {
  vi.setSystemTime(d);
  runDueClockMoves(d);
}

function seedLive(market: Market, value: number, fetchedAt: Date, sessionYmd: string): void {
  const { ticker, quote } = INSTRUMENTS[market];
  insertLiveMarketQuote({
    symbol: ticker, kind: "equity", currency: quote, value, session_ymd: sessionYmd, previous_value: null, fetched_at: fetchedAt.toISOString(),
  });
}

function seedBar(market: Market, ymd: string, close: number): void {
  const { ticker, quote } = INSTRUMENTS[market];
  db.prepare(`INSERT INTO equity_daily (ticker, trade_date, close, currency) VALUES (?, ?, ?, ?)`).run(ticker, ymd, close, quote);
}

const rowValue = (market: Market) => buildDashboardAccountRow(accountByMarket.get(market)!, "clp")!.current_value!;
/** The account's value computed afresh: what the row must agree with. */
const todayValue = (market: Market) => accountValueAt(accountByMarket.get(market)!, chileCalendarTodayYmd(), "clp")!.value;

beforeAll(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const leaf = db.prepare(`SELECT id FROM asset_groups WHERE slug LIKE 'brokerage_acciones__%' ORDER BY id LIMIT 1`).get() as
    | { id: number }
    | undefined;
  if (!leaf) throw new Error("no brokerage_acciones leaf in the test database");
  const insertAccount = db.prepare(
    `INSERT INTO accounts (asset_group_id, name, notes, import_key, equity_ticker) VALUES (?, ?, ?, ?, ?)`
  );
  for (const market of MARKETS) {
    const { ticker, quote } = INSTRUMENTS[market];
    declareTestInstrument(ticker, { market_kind: market, quote_currency: quote });
    const key = `${NOTE}|${market}`;
    const id = Number(insertAccount.run(leaf.id, `Vitest price edges ${market}`, key, key, ticker).lastInsertRowid);
    accountByMarket.set(market, id);
    insertMovement({
      accountId: id, amount: 100_000, currency: "clp", occurredOn: bought, note: NOTE, flowKind: "stock_buy", unitsDelta: UNITS,
      evidence: APP_EVIDENCE,
    });
    placeAccount(id);
  }
});

// Every account is valued from the day it bought (the daily series refuses money with no value).
beforeEach(() => {
  for (const market of MARKETS) seedBar(market, bought, PRIOR);
});

afterEach(() => {
  restoreTables();
  for (const { ticker } of Object.values(INSTRUMENTS)) db.prepare(`DELETE FROM equity_daily WHERE ticker = ?`).run(ticker);
  clearAggregationCache();
});

afterAll(() => {
  for (const id of accountByMarket.values()) {
    removeAccountPlacement(id);
    deleteMovements(db.prepare(`SELECT id FROM movements WHERE account_id = ?`).pluck().all(id) as number[]);
    db.prepare(`DELETE FROM accounts WHERE id = ?`).run(id);
  }
  for (const { ticker } of Object.values(INSTRUMENTS)) {
    db.prepare(`DELETE FROM market_symbols WHERE ticker = ?`).run(ticker);
    db.prepare(`DELETE FROM market_display_series WHERE source = 'account' AND kind = 'equity' AND upper(series_key) = ?`).run(ticker);
  }
  vi.useRealTimers();
  setSessionEdgesHandledUntilForTest(Date.now());
  setLiveQuoteExpiriesHandledUntilForTest(Date.now());
  forgetNextClockMoveForTest();
  clearAggregationCache();
});

function mapNode(root: NavValueMapNodeDto, slug: string): NavValueMapNodeDto {
  const find = (n: NavValueMapNodeDto): NavValueMapNodeDto | undefined =>
    n.slug === slug ? n : (n.children ?? []).map(find).find((hit) => hit != null);
  const hit = find(root);
  if (!hit) throw new Error(`no ${slug} node in the value map`);
  return hit;
}

describe("cached figures across an instant that changes where today's price comes from", () => {
  /** The close with its grace: the first instant `marketPhase` reads `after_close`. */
  const closeEdge = (market: Market, ymd: string) =>
    marketLocalInstant(market, ymd, marketSessionTimes(market, ymd)!.close + requireMarket(market).close_grace_minutes);

  it("Santiago's close with the day's bar on file: the dashboard builds, rows and bucket agreeing", async () => {
    const day = sessionDay("santiago", (ymd) => [plus(closeEdge("santiago", ymd), -1), closeEdge("santiago", ymd)]);
    const edge = closeEdge("santiago", day);
    seedBar("santiago", priorMarketSessionYmd("santiago", day)!, PRIOR);
    // The bar lands before the close's grace ends: in session the live quote still wins.
    seedBar("santiago", day, BAR);
    db.prepare(`DELETE FROM live_market_quotes`).run();
    startAt(plus(edge, -1));
    seedLive("santiago", LIVE, plus(edge, -1), day);
    await buildDashboardPagePayload("clp");
    expect(rowValue("santiago")).toBeCloseTo(UNITS * LIVE, 6);

    vi.setSystemTime(edge);
    // The headline follows the clock at once; the cached rows do not until the edge runs.
    await expect(buildDashboardPagePayload("clp")).rejects.toThrow(/is not the figure it is shown beside/);

    runDueClockMoves(edge);
    const payload = await buildDashboardPagePayload("clp");
    expect(rowValue("santiago")).toBeCloseTo(UNITS * BAR, 6);
    expect(Math.abs(mapNode(payload.value_map, "brokerage").value! - payload.totals.buckets.brokerage!)).toBeLessThan(1);
  }, 120_000);

  it("the market's midnight with no bar for the day: the held print gives way to the older bar", () => {
    // New York's midnight in a month when Chile is ahead of it: the rows outlive Chile's own
    // midnight, so only the market's edge can drop them.
    const midnight = (ymd: string) => plus(dateAtTimeZoneWallClock(ymd, 23, 59, "America/New_York"), 1);
    const day = sessionDay("nyse", (ymd) => [plus(midnight(ymd), -30), midnight(ymd)]);
    seedBar("nyse", priorMarketSessionYmd("nyse", day)!, PRIOR);
    db.prepare(`DELETE FROM live_market_quotes`).run();
    // The quote aged out before the start, so no expiry is left to drop the row for the edge.
    seedLive("nyse", LIVE, plus(midnight(day), -60), day);
    startAt(plus(midnight(day), -30));
    const held = rowValue("nyse");
    requestAt(midnight(day));
    expect(todayValue("nyse")).not.toBeCloseTo(held, 0);
    expect(rowValue("nyse")).toBeCloseTo(todayValue("nyse"), 6);
  });

  it("a quote that ages out in session: the live quote gives way to the bar", () => {
    const at = (ymd: string) => dateAtTimeZoneWallClock(ymd, 11, 0, "America/New_York");
    const day = sessionDay("nyse", (ymd) => [at(ymd), plus(at(ymd), 11)]);
    seedBar("nyse", priorMarketSessionYmd("nyse", day)!, PRIOR);
    db.prepare(`DELETE FROM live_market_quotes`).run();
    startAt(at(day));
    seedLive("nyse", LIVE, at(day), day);
    const live = rowValue("nyse");
    requestAt(plus(at(day), 11));
    expect(todayValue("nyse")).not.toBeCloseTo(live, 0);
    expect(rowValue("nyse")).toBeCloseTo(todayValue("nyse"), 6);
  });

  it("the fx day end after the live pair expired: the older close gives way to the session's last rate", () => {
    const dayEnd = (ymd: string) => dateAtTimeZoneWallClock(ymd, 17, 5, "America/New_York");
    const day = sessionDay("nyse", (ymd) => [plus(dayEnd(ymd), -20), dayEnd(ymd)]);
    // The day's close is not stored yet; its stock bar is, so only the rate moves.
    db.prepare(`DELETE FROM fx_daily WHERE date >= ?`).run(day);
    const stored = db.prepare(`SELECT clp_per_usd FROM fx_daily ORDER BY date DESC LIMIT 1`).get() as { clp_per_usd: number };
    seedBar("nyse", day, BAR);
    db.prepare(`DELETE FROM live_market_quotes`).run();
    startAt(plus(dayEnd(day), -20));
    insertLiveMarketQuote({
      symbol: "USD_CLP", kind: "fx", currency: null, value: stored.clp_per_usd * 1.05, session_ymd: day,
      previous_value: stored.clp_per_usd, fetched_at: plus(dayEnd(day), -20).toISOString(),
    });
    const live = rowValue("nyse");

    // Ten minutes on, the quote is too old: an earlier day's stored close.
    requestAt(plus(dayEnd(day), -5));
    const expired = rowValue("nyse");
    expect(expired).not.toBeCloseTo(live, 0);
    expect(expired).toBeCloseTo(todayValue("nyse"), 6);

    requestAt(dayEnd(day));
    expect(rowValue("nyse")).toBeCloseTo(live, 6);
    expect(rowValue("nyse")).toBeCloseTo(todayValue("nyse"), 6);
  });

  it("a quote expires once per symbol, on its newest regular row; off-hours trades never do", () => {
    const at = new Date();
    db.prepare(`DELETE FROM live_market_quotes`).run();
    seedLive("nyse", LIVE, plus(at, -30), "2000-01-03");
    seedLive("nyse", LIVE, plus(at, -20), "2000-01-03");
    for (const market of ["nyse", "tokyo"] as const) {
      insertLiveMarketQuote({
        symbol: INSTRUMENTS[market].ticker, kind: "equity", currency: "usd", value: LIVE, session_ymd: "2000-01-03", previous_value: null,
        fetched_at: at.toISOString(), price_session: "post", traded_at: at.toISOString(),
      });
    }
    expect(liveQuoteExpiries()).toEqual([
      { symbol: INSTRUMENTS.nyse.ticker, kind: "equity", atMs: plus(at, -20).getTime() + liveQuotesMaxAgeMs() + 1 },
    ]);
  });

  describe.each(["tokyo", "hong_kong"] as const)("%s's lunch break", (market) => {
    const breakAt = (ymd: string, which: "breakStart" | "breakEnd") => {
      const minutes = marketSessionTimes(market, ymd)![which];
      return minutes == null ? null : marketLocalInstant(market, ymd, minutes);
    };
    /** A session with a lunch break, the bar before it on file. */
    const lunch = () => {
      const day = sessionDay(market, (ymd) => {
        const start = breakAt(ymd, "breakStart");
        const end = breakAt(ymd, "breakEnd");
        return start == null || end == null ? null : [plus(start, -20), end];
      });
      seedBar(market, priorMarketSessionYmd(market, day)!, PRIOR);
      db.prepare(`DELETE FROM live_market_quotes`).run();
      return { day, start: breakAt(day, "breakStart")!, end: breakAt(day, "breakEnd")! };
    };

    it("starts: an expired morning quote is held again", () => {
      const { day, start } = lunch();
      seedLive(market, LIVE, plus(start, -20), day);
      startAt(plus(start, -1));
      const bar = rowValue(market);
      requestAt(start);
      expect(todayValue(market)).not.toBeCloseTo(bar, 0);
      expect(rowValue(market)).toBeCloseTo(todayValue(market), 6);
    });

    it("ends with no fresh tick: the held print gives way to the bar", () => {
      const { day, start, end } = lunch();
      seedLive(market, LIVE, plus(start, -1), day);
      startAt(plus(end, -1));
      const held = rowValue(market);
      requestAt(end);
      expect(todayValue(market)).not.toBeCloseTo(held, 0);
      expect(rowValue(market)).toBeCloseTo(todayValue(market), 6);
    });
  });
});
