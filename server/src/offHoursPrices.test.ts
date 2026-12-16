import { afterEach, describe, expect, it } from "vitest";
import { db } from "./db.js";
import { equityHeldSessionQuote } from "./equityQuote.js";
import { enrichEodSeriesFromMeta, parseYahooDailyCloseSeries } from "./equityYahooEod.js";
import {
  getLatestLiveEquityQuoteRow,
  getLatestOffHoursEquityQuoteRow,
  insertLiveMarketQuote,
  pruneLiveMarketQuotes,
} from "./liveMarketQuotesDb.js";
import { writeStreamOffHoursQuotes } from "./liveMarketQuotesSync.js";
import { liveQuoteMovesSince, resetLiveQuotesStampForTest } from "./liveQuotesStamp.js";
import {
  forgetOffHoursPricesSettingForTest,
  nyseOffHoursSessionAt,
  offHoursLiveInputKey,
  setOffHoursPricesSetting,
} from "./offHoursPrices.js";
import { NYSE, nextMarketSessionYmd } from "./marketSession.js";

const T = "VTOFFH";

function deleteRows(): void {
  db.prepare(`DELETE FROM live_market_quotes WHERE symbol = ?`).run(T);
  db.prepare(`DELETE FROM equity_daily WHERE ticker = ?`).run(T);
}

afterEach(deleteRows);

const at = (iso: string) => new Date(iso);

describe("nyseOffHoursSessionAt (EST, New York = UTC−5)", () => {
  it("names each window of a trading day and the day it counts toward", () => {
    expect(nyseOffHoursSessionAt(at("2026-12-07T09:30:00Z"))).toEqual({ session: "pre", sessionYmd: "2026-12-07" }); // 04:30
    expect(nyseOffHoursSessionAt(at("2026-12-07T15:00:00Z"))).toBeNull(); // 10:00, regular
    expect(nyseOffHoursSessionAt(at("2026-12-07T21:00:00Z"))).toEqual({ session: "post", sessionYmd: "2026-12-07" }); // 16:00
    expect(nyseOffHoursSessionAt(at("2026-12-08T00:59:00Z"))).toEqual({ session: "post", sessionYmd: "2026-12-07" }); // 19:59
    expect(nyseOffHoursSessionAt(at("2026-12-08T01:00:00Z"))).toEqual({ session: "overnight", sessionYmd: "2026-12-08" }); // 20:00
    expect(nyseOffHoursSessionAt(at("2026-12-08T01:30:00Z"))).toEqual({ session: "overnight", sessionYmd: "2026-12-08" }); // 20:30
    expect(nyseOffHoursSessionAt(at("2026-12-08T08:59:00Z"))).toEqual({ session: "overnight", sessionYmd: "2026-12-08" }); // 03:59
  });

  it("opens Sunday night into Monday, never Friday night or Saturday", () => {
    expect(nyseOffHoursSessionAt(at("2026-12-07T02:47:00Z"))).toEqual({ session: "overnight", sessionYmd: "2026-12-07" }); // Sun 21:47
    expect(nyseOffHoursSessionAt(at("2026-12-07T01:00:00Z"))).toEqual({ session: "overnight", sessionYmd: "2026-12-07" }); // Sun 20:00
    expect(nyseOffHoursSessionAt(at("2026-12-07T00:59:00Z"))).toBeNull(); // Sun 19:59
    expect(nyseOffHoursSessionAt(at("2026-12-12T01:00:00Z"))).toBeNull(); // Fri 20:00
    expect(nyseOffHoursSessionAt(at("2026-12-12T03:00:00Z"))).toBeNull(); // Fri 22:00
    expect(nyseOffHoursSessionAt(at("2026-12-12T17:00:00Z"))).toBeNull(); // Sat 12:00
    expect(nyseOffHoursSessionAt(at("2026-12-06T02:00:00Z"))).toBeNull(); // Sat 21:00
  });

  it("runs no overnight into a holiday, and runs the one out of it", () => {
    // Thanksgiving 2026-11-26 (Thursday).
    expect(nyseOffHoursSessionAt(at("2026-11-26T03:00:00Z"))).toBeNull(); // Wed 22:00
    expect(nyseOffHoursSessionAt(at("2026-11-26T20:00:00Z"))).toBeNull(); // Thu 15:00
    expect(nyseOffHoursSessionAt(at("2026-11-27T03:00:00Z"))).toEqual({ session: "overnight", sessionYmd: "2026-11-27" }); // Thu 22:00
    expect(nextMarketSessionYmd(NYSE, "2026-11-25")).toBe("2026-11-27");
  });

  it("starts post-market at the early close (13:00 on 2026-11-27)", () => {
    expect(nyseOffHoursSessionAt(at("2026-11-27T17:59:00Z"))).toBeNull(); // 12:59, regular
    expect(nyseOffHoursSessionAt(at("2026-11-27T18:00:00Z"))).toEqual({ session: "post", sessionYmd: "2026-11-27" }); // 13:00
  });
});

function seedRow(value: number, session: "regular" | "pre" | "post" | "overnight", sessionYmd: string, tradedAt: string, fetchedAt: string): void {
  insertLiveMarketQuote({
    symbol: T,
    kind: "equity",
    currency: "usd",
    value,
    session_ymd: sessionYmd,
    previous_value: null,
    fetched_at: fetchedAt,
    price_session: session,
    traded_at: tradedAt,
  });
}

describe("off-hours rows stay apart from the regular readers", () => {
  it("the regular reader and the held print never see an off-hours row", () => {
    const now = new Date();
    seedRow(100, "regular", "2026-05-19", "2026-05-19T20:00:00.000Z", new Date(now.getTime() - 60_000).toISOString());
    seedRow(103, "post", "2026-05-19", "2026-05-19T22:30:00.000Z", now.toISOString());
    expect(getLatestLiveEquityQuoteRow(T)?.value).toBe(100);
    const tueAfterClose = new Date("2026-05-19T17:00:00-04:00");
    expect(equityHeldSessionQuote(T, tueAfterClose)?.price).toBe(100);
  });

  it("the off-hours reader takes the latest trade, not the latest write", () => {
    const now = new Date().toISOString();
    seedRow(103, "post", "2026-12-07", "2026-12-07T23:58:00.000Z", now);
    // A replayed older print written later does not win.
    seedRow(99, "post", "2026-12-07", "2026-12-07T21:05:00.000Z", now);
    const row = getLatestOffHoursEquityQuoteRow(T);
    expect(row?.value).toBe(103);
    expect(row?.price_session).toBe("post");
    expect(row?.traded_at).toBe("2026-12-07T23:58:00.000Z");
  });

  it("refuses an off-hours row without its trade time", () => {
    expect(() =>
      insertLiveMarketQuote({
        symbol: T,
        kind: "equity",
        currency: "usd",
        value: 1,
        session_ymd: "2026-12-07",
        previous_value: null,
        fetched_at: new Date().toISOString(),
        price_session: "overnight",
      })
    ).toThrow(/trade time/);
  });

  it("pruning keeps each symbol's latest off-hours trade through the weekend", () => {
    const old = new Date(Date.now() - 60 * 60 * 60 * 1000).toISOString();
    seedRow(101, "post", "2026-12-04", "2026-12-04T23:00:00.000Z", old);
    seedRow(102, "post", "2026-12-04", "2026-12-05T00:58:00.000Z", old);
    seedRow(100, "regular", "2026-12-04", "2026-12-04T21:00:00.000Z", old);
    pruneLiveMarketQuotes(48);
    const left = db.prepare(`SELECT value FROM live_market_quotes WHERE symbol = ? ORDER BY value`).all(T) as { value: number }[];
    expect(left.map((r) => r.value)).toEqual([102]);
  });
});

describe("writeStreamOffHoursQuotes", () => {
  afterEach(() => {
    db.prepare(`UPDATE display_settings SET off_hours_prices = 0, updated_at = NULL WHERE id = 1`).run();
    forgetOffHoursPricesSettingForTest();
  });

  it("with the setting off, writes the row and announces nothing", () => {
    setOffHoursPricesSetting(false);
    const since = new Date(Date.now() - 1_000).toISOString();
    resetLiveQuotesStampForTest(since);
    const tradeMs = Date.parse("2026-12-07T02:48:00Z");
    const result = writeStreamOffHoursQuotes([
      { symbol: T, price: 726.5, timeMs: tradeMs, previousClose: 728.08, session: "overnight", sessionYmd: "2026-12-07" },
    ]);
    expect(result.changedTickers).toEqual([T]);
    expect(getLatestOffHoursEquityQuoteRow(T)?.value).toBe(726.5);
    expect(liveQuoteMovesSince(since)?.tickers ?? []).toEqual([]);
  });

  it("writes its own row and announces the off-hours input, never the ticker", () => {
    setOffHoursPricesSetting(true);
    const since = new Date(Date.now() - 1_000).toISOString();
    resetLiveQuotesStampForTest(since);
    const tradeMs = Date.parse("2026-12-07T02:48:00Z");
    const result = writeStreamOffHoursQuotes([
      { symbol: T, price: 726.9, timeMs: tradeMs, previousClose: 728.08, session: "overnight", sessionYmd: "2026-12-07" },
    ]);
    expect(result.changedTickers).toEqual([T]);
    const row = getLatestOffHoursEquityQuoteRow(T);
    expect(row).toMatchObject({ value: 726.9, price_session: "overnight", session_ymd: "2026-12-07", previous_value: null });
    expect(row?.traded_at).toBe(new Date(tradeMs).toISOString());
    expect(getLatestLiveEquityQuoteRow(T)).toBeNull();
    const moves = liveQuoteMovesSince(since);
    expect(moves?.tickers).toContain(offHoursLiveInputKey(T));
    expect(moves?.tickers).not.toContain(T);
  });
});

describe("Yahoo guards (off-hours trading from 2026-12-06)", () => {
  const sec = (iso: string) => Math.floor(Date.parse(iso) / 1000);
  const chart = (ts: number[], closes: number[], instrumentType?: string) => ({
    meta: instrumentType ? { instrumentType } : undefined,
    timestamp: ts,
    indicators: { quote: [{ close: closes }] },
  });

  it("refuses repeated or backward bar dates", () => {
    expect(() =>
      parseYahooDailyCloseSeries("SPY", chart([sec("2026-12-03T14:30:00Z"), sec("2026-12-03T18:00:00Z")], [1, 2]))
    ).toThrow(/repeat/);
    expect(() =>
      parseYahooDailyCloseSeries("SPY", chart([sec("2026-12-04T14:30:00Z"), sec("2026-12-03T14:30:00Z")], [1, 2]))
    ).toThrow(/go back/);
  });

  it("refuses a stock's bar stamped at an overnight session's start", () => {
    // Monday's bar stamped Sunday 21:00 New York would be dated Sunday and dropped.
    expect(() =>
      parseYahooDailyCloseSeries("SPY", chart([sec("2026-12-04T14:30:00Z"), sec("2026-12-07T02:00:00Z")], [1, 2], "ETF"))
    ).toThrow(/outside its trading day/);
    // An index keeps its own stamps.
    expect(
      parseYahooDailyCloseSeries("DX-Y.NYB", chart([sec("2026-12-04T05:00:00Z"), sec("2026-12-07T02:00:00Z")], [1, 2], "INDEX")).series
        .dates
    ).toEqual(["2026-12-04"]);
  });

  it("never stores a stock's off-hours meta price as the close", () => {
    const series = { dates: ["2026-12-03"], closes: [600] };
    expect(() =>
      enrichEodSeriesFromMeta(NYSE, "SPY", series, { regularMarketPrice: 605, regularMarketTime: sec("2026-12-04T23:30:00Z"), instrumentType: "ETF" }, "2026-12-04")
    ).toThrow(/outside the regular session/);
    const ok = enrichEodSeriesFromMeta(NYSE,
      "SPY",
      series,
      { regularMarketPrice: 605, regularMarketTime: sec("2026-12-04T21:00:00Z"), instrumentType: "ETF" },
      "2026-12-04"
    );
    expect(ok.series.closes).toEqual([600, 605]);
    // An index's late print (^GSPC at 16:45) is not held to the stock window.
    const index = enrichEodSeriesFromMeta(NYSE,
      "DX-Y.NYB",
      series,
      { regularMarketPrice: 105, regularMarketTime: sec("2026-12-04T21:45:00Z"), instrumentType: "INDEX" },
      "2026-12-04"
    );
    expect(index.usedMetaClose).toBe(true);
  });
});
