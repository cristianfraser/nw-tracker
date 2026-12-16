import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { clearAggregationCache } from "./cacheRegistry.js";
import { dateAtTimeZoneWallClock } from "./chileDate.js";
import { db } from "./db.js";
import { equityHeldSessionQuote, resolveEquityQuote, shouldUseLiveEquityQuote } from "./equityQuote.js";
import { insertLiveMarketQuote } from "./liveMarketQuotesDb.js";
import { isMarketTradingDay, marketPhase, marketSessionTimes, priorMarketSessionYmd } from "./marketSession.js";
import { declareTestInstrument } from "./test/instrumentFixtures.js";
import { snapshotTables } from "./test/snapshotTables.js";

/**
 * Tokyo's lunch break (11:30–12:30 local): the live gate is off and no bar exists yet, so the
 * morning's last print is held until the afternoon opens (docs/market-data-model-plan.md phase 6).
 */

const TICKER = "VITESTTSE.T";
const restoreTables = snapshotTables(["live_market_quotes", "mark_input_changes"]);
const tokyo = (ymd: string, hour: number, minute: number) => dateAtTimeZoneWallClock(ymd, hour, minute, "Asia/Tokyo");

let session = "";
let prior = "";

beforeAll(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  // A Tokyo session with a lunch break, a year back (inside the sessions on file).
  const from = new Date(Date.now() - 365 * 86_400_000).toISOString().slice(0, 10);
  for (let d = from; ; d = new Date(Date.parse(`${d}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10)) {
    if (isMarketTradingDay("tokyo", d) && marketSessionTimes("tokyo", d)?.breakStart != null) {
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
});
