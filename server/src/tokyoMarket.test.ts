import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { clearAggregationCache } from "./cacheRegistry.js";
import { dateAtTimeZoneWallClock } from "./chileDate.js";
import { db } from "./db.js";
import { equityHeldSessionQuote, resolveEquityQuote, shouldUseLiveEquityQuote } from "./equityQuote.js";
import { holdingPriceAt, type InstrumentHolding } from "./holdingPrices.js";
import { liveDayAnchorYmdForMarket } from "./liveDayAnchor.js";
import { insertLiveMarketQuote } from "./liveMarketQuotesDb.js";
import { isMarketTradingDay, marketPhase, marketSessionTimes, priorMarketSessionYmd } from "./marketSession.js";
import { declareTestInstrument } from "./test/instrumentFixtures.js";
import { snapshotTables } from "./test/snapshotTables.js";

/**
 * Tokyo's lunch break (11:30–12:30 local): the live gate is off and no bar exists yet, so the
 * morning's last print is held until the afternoon opens (docs/history/market-data-model-plan.md phase 6).
 */

const TICKER = "VITESTTSE.T";
const restoreTables = snapshotTables(["live_market_quotes", "mark_input_changes"]);
const tokyo = (ymd: string, hour: number, minute: number) => dateAtTimeZoneWallClock(ymd, hour, minute, "Asia/Tokyo");
const chile = (ymd: string, hour: number, minute: number) => dateAtTimeZoneWallClock(ymd, hour, minute, "America/Santiago");

let session = "";
let prior = "";

beforeAll(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  // A Tokyo session with a lunch break, a year back (inside the sessions on file).
  const from = new Date(Date.now() - 365 * 86_400_000).toISOString().slice(0, 10);
  for (let d = from; ; d = new Date(Date.parse(`${d}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10)) {
    // Chile on summer time (UTC−3): the break is 23:30–00:30 Chile, across Chile midnight (decision B1).
    if (isMarketTradingDay("tokyo", d) && marketSessionTimes("tokyo", d)?.breakStart != null && chile(d, 12, 0).getUTCHours() === 15) {
      session = d;
      break;
    }
  }
  prior = priorMarketSessionYmd("tokyo", session)!;
  declareTestInstrument(TICKER, { market_kind: "tokyo", quote_currency: "jpy", instrument_type: "EQUITY", display_symbol: "VITESTTSE" });
  db.prepare(`INSERT INTO equity_daily (ticker, trade_date, close, currency) VALUES (?, ?, 8000, 'jpy')`).run(TICKER, prior);
  insertLiveMarketQuote({
    symbol: TICKER,
    kind: "equity",
    currency: "jpy",
    value: 8_120,
    session_ymd: session,
    previous_value: 8_000,
    fetched_at: tokyo(session, 11, 29).toISOString(),
  });
});

afterEach(() => clearAggregationCache());

afterAll(() => {
  db.prepare(`DELETE FROM equity_daily WHERE ticker = ?`).run(TICKER);
  db.prepare(`DELETE FROM market_symbols WHERE ticker = ?`).run(TICKER);
  restoreTables();
  vi.useRealTimers();
});

describe("Tokyo lunch break", () => {
  it("is a break between the morning and afternoon sessions", () => {
    expect(marketPhase("tokyo", tokyo(session, 10, 0))).toBe("open");
    expect(marketPhase("tokyo", tokyo(session, 11, 45))).toBe("break");
    expect(marketPhase("tokyo", tokyo(session, 12, 31))).toBe("open");
  });

  it("holds the morning's last print through the break, never yesterday's close", () => {
    const at = tokyo(session, 11, 45);
    vi.setSystemTime(at);
    expect(shouldUseLiveEquityQuote(TICKER, session, at)).toBe(false);
    expect(equityHeldSessionQuote(TICKER, at)?.price).toBe(8_120);
    const q = resolveEquityQuote(TICKER, session, { preferLive: true, now: at });
    expect(q?.price).toBe(8_120);
  });

  it("is live again from the afternoon open, and holds nothing before the morning open", () => {
    const pm = tokyo(session, 12, 31);
    vi.setSystemTime(pm);
    expect(shouldUseLiveEquityQuote(TICKER, session, pm)).toBe(true);
    expect(equityHeldSessionQuote(TICKER, pm)).toBeNull();
    const early = tokyo(session, 8, 30);
    vi.setSystemTime(early);
    expect(equityHeldSessionQuote(TICKER, early)).toBeNull();
  });

  it("holds the print across Chile midnight, against the prior close read settled", () => {
    const h = { kind: "stock", ticker: TICKER, quote: "jpy" } as InstrumentHolding;
    // 11:45 Tokyo = 23:45 Chile the evening before the session's date.
    const evening = tokyo(session, 11, 45);
    vi.setSystemTime(evening);
    const chileDay = new Date(evening.getTime() - 3 * 3_600_000).toISOString().slice(0, 10);
    expect(chileDay < session).toBe(true);
    expect(holdingPriceAt(h, chileDay, { now: evening })?.price).toBe(8_120);
    const anchor = liveDayAnchorYmdForMarket("tokyo", evening);
    expect(anchor).toBe(chileDay);
    expect(holdingPriceAt(h, anchor, { now: evening, settled: true })?.price).toBe(8_000);
    // 12:10 Tokyo = 00:10 Chile on the session's date: still the break, still the held print.
    const midnight = tokyo(session, 12, 10);
    vi.setSystemTime(midnight);
    expect(holdingPriceAt(h, session, { now: midnight })?.price).toBe(8_120);
    expect(liveDayAnchorYmdForMarket("tokyo", midnight)).toBe(chileDay);
  });
});
