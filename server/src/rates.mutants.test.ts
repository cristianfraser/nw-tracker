import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { clearAggregationCache } from "./cacheRegistry.js";
import { db } from "./db.js";
import { insertLiveMarketQuote } from "./liveMarketQuotesDb.js";
import { clearFxConversionWarnings, takeFxConversionWarnings } from "./fxConversionWarnings.js";
import {
  conversionPairs,
  convertCurrency,
  convertFlow,
  convertFlowOrNull,
  currencyCodes,
  flowEventInUnit,
  isCurrencyCode,
  nativeFlowLeg,
  pairBidAskOnOrBefore,
  pairHasStoredQuote,
  pairKeepsBidAsk,
  pairRateOnOrBefore,
  pairStoredDates,
  referenceAmountAtMid,
  roundReferenceAmount,
  storedPairRate,
  storedPairRatesInRange,
  storedPairRatesOnOrBefore,
} from "./rates.js";
import { snapshotTables } from "./test/snapshotTables.js";

const restoreTables = snapshotTables(["fx_daily", "fx_daily_bid_ask", "uf_daily", "eur_daily", "fx_rates", "live_market_quotes"]);
afterAll(() => restoreTables());

// Past days read stored rows: 2000-01-04 has every pair (USD/CLP mid 1000, bid 990, ask 1010, UF 40000,
// EUR/CLP 1100, EUR/USD 1.1); 1990 has none. 2100-06-01 is "today" under NOW.
const P = "2000-01-04";
const P2 = "2000-01-06";
const NONE = "1990-01-02";
const NOW = new Date("2100-06-01T15:00:00Z");
const T = "2100-06-01";
const Y = "2100-05-30";

beforeAll(() => {
  db.prepare(`INSERT OR REPLACE INTO fx_daily (date, clp_per_usd) VALUES (?, 1000)`).run(P);
  db.prepare(`INSERT OR REPLACE INTO fx_daily (date, clp_per_usd) VALUES (?, 1100)`).run(P2);
  db.prepare(`INSERT OR REPLACE INTO fx_daily_bid_ask (date, buy_clp_per_usd, sell_clp_per_usd, source) VALUES (?, 1010, 990, 'manual')`).run(P);
  db.prepare(`INSERT OR REPLACE INTO uf_daily (date, clp_per_uf) VALUES (?, 40000)`).run(P);
  db.prepare(`INSERT OR REPLACE INTO eur_daily (date, clp_per_eur) VALUES (?, 1100)`).run(P);
  db.prepare(`INSERT OR REPLACE INTO fx_rates (base, quote, date, mid, source) VALUES ('eur', 'usd', ?, 1.1, 'test')`).run(P);
});

describe("currency codes", () => {
  it("lists the currencies table plus uf, and recognizes only those", () => {
    expect(currencyCodes()).toEqual(expect.arrayContaining(["clp", "usd", "uf"]));
    expect(isCurrencyCode("uf")).toBe(true);
    expect(isCurrencyCode("usd")).toBe(true);
    expect(isCurrencyCode("zzz")).toBe(false);
  });
});

describe("conversion paths", () => {
  it("names the pairs a conversion walks: none, one direct, two through a hub", () => {
    expect(conversionPairs("usd", "usd")).toEqual([]);
    expect(conversionPairs("usd", "clp")).toEqual([{ base: "usd", quote: "clp" }]);
    expect(conversionPairs("clp", "usd")).toEqual([{ base: "usd", quote: "clp" }]);
    expect(conversionPairs("uf", "usd")).toEqual([
      { base: "uf", quote: "clp" },
      { base: "usd", quote: "clp" },
    ]);
    expect(conversionPairs("eur", "uf")).toEqual([
      { base: "eur", quote: "clp" },
      { base: "uf", quote: "clp" },
    ]);
    expect(() => conversionPairs("usd", "zzz")).toThrow("rates: no pair path from usd to zzz");
  });

  it("a registered pair is asked as registered, never inverted or unknown", () => {
    expect(pairHasStoredQuote({ base: "usd", quote: "clp" }, P)).toBe(true);
    expect(pairHasStoredQuote({ base: "usd", quote: "clp" }, NONE)).toBe(false);
    expect(() => pairHasStoredQuote({ base: "clp", quote: "usd" }, P)).toThrow("rates: clp/usd is not a registered pair");
    expect(() => pairHasStoredQuote({ base: "usd", quote: "zzz" }, P)).toThrow("rates: usd/zzz is not a registered pair");
  });

  it("stored dates are ascending and include the seeded rows", () => {
    const dates = pairStoredDates({ base: "usd", quote: "clp" });
    expect(dates).toEqual([...dates].sort());
    expect(dates).toEqual(expect.arrayContaining([P, P2]));
  });
});

describe("convertCurrency", () => {
  it("walks a hub: UF → pesos (mid) → dollars at the ask, a missing leg is null, no path throws", () => {
    expect(convertCurrency(1, "uf", "usd", P, { side: "asset" })).toBeCloseTo(40000 / 1010, 9);
    expect(convertCurrency(1, "uf", "usd", P, { side: "debt" })).toBeCloseTo(40000 / 990, 9);
    expect(convertCurrency(1, "uf", "usd", NONE, { side: "asset" })).toBeNull();
    expect(convertCurrency(1, "uf", "eur", P, { side: "mid" })).toBeCloseTo(40000 / 1100, 9);
    expect(convertCurrency(1, "eur", "usd", NONE, { side: "mid" })).toBeNull();
    // The first leg (UF) has no row but the second (pesos → dollars) does: a missing leg stays null, never 0.
    db.prepare(`INSERT OR REPLACE INTO fx_daily (date, clp_per_usd) VALUES ('1991-01-02', 1000)`).run();
    expect(convertCurrency(1, "uf", "usd", "1991-01-02", { side: "asset" })).toBeNull();
    expect(() => convertCurrency(1, "usd", "zzz", P, { side: "asset" })).toThrow("rates: no pair path from usd to zzz");
  });
});

describe("pair rates", () => {
  it("a direct pair's rate: mid, reciprocal when registered the other way, null without a row, throws without a pair", () => {
    expect(pairRateOnOrBefore("usd", "clp", P)).toEqual({ date: P, mid: 1000 });
    expect(pairRateOnOrBefore("clp", "usd", P)?.mid).toBeCloseTo(0.001, 12);
    expect(pairRateOnOrBefore("eur", "usd", NONE)).toBeNull();
    expect(() => pairRateOnOrBefore("usd", "uf", P)).toThrow("rates: no direct pair usd/uf");
  });

  it("the stored rate reads on or before the day, reciprocal when inverted, null before the series", () => {
    expect(storedPairRate("usd", "clp", "2000-01-05")).toEqual({ date: P, mid: 1000 });
    expect(storedPairRate("clp", "usd", P)?.mid).toBeCloseTo(0.001, 12);
    expect(storedPairRate("usd", "clp", NONE)).toBeNull();
    expect(storedPairRate("clp", "usd", NONE)).toBeNull();
    expect(storedPairRate("usd", "clp", null)).toBeNull();
    expect(() => storedPairRate("usd", "uf", P)).toThrow("rates: no direct pair usd/uf");
  });

  it("a range holds exact dates only, both ends included, empty for a reversed or empty bound", () => {
    expect(storedPairRatesInRange("usd", "clp", P, P2)).toEqual(
      new Map([
        [P, 1000],
        [P2, 1100],
      ])
    );
    expect(storedPairRatesInRange("usd", "clp", P, P)).toEqual(new Map([[P, 1000]]));
    expect(storedPairRatesInRange("usd", "clp", P2, P).size).toBe(0);
    expect(storedPairRatesInRange("usd", "clp", "", P2).size).toBe(0);
    expect(storedPairRatesInRange("usd", "clp", P, "").size).toBe(0);
    expect(storedPairRatesInRange("clp", "usd", P, P).get(P)).toBeCloseTo(0.001, 12);
  });

  it("on-or-before rates agree between a few dates and a long list, and include today's rows past the history tier", () => {
    expect(storedPairRatesOnOrBefore("usd", "clp", []).size).toBe(0);
    const few = storedPairRatesOnOrBefore("usd", "clp", ["1900-01-01", P, "2000-01-05", P2]);
    expect(few.has("1900-01-01")).toBe(false);
    expect([few.get(P), few.get("2000-01-05"), few.get(P2)]).toEqual([1000, 1000, 1100]);

    db.prepare(`INSERT OR REPLACE INTO fx_daily (date, clp_per_usd) VALUES ('2999-01-01', 1234)`).run();
    const dates = ["1900-01-01", P, "2000-01-05", P2, ...Array.from({ length: 20 }, (_, i) => `2001-02-${String(i + 1).padStart(2, "0")}`), "2999-01-02"];
    const long = storedPairRatesOnOrBefore("usd", "clp", dates);
    expect(long.has("1900-01-01")).toBe(false);
    expect([long.get(P), long.get("2000-01-05"), long.get(P2)]).toEqual([1000, 1000, 1100]);
    expect(long.get("2999-01-02")).toBe(1234);
    expect(storedPairRatesOnOrBefore("clp", "usd", dates).get(P)).toBeCloseTo(0.001, 12);
  });

  it("only USD/CLP keeps buy and sell rates", () => {
    expect(pairKeepsBidAsk("usd", "clp")).toBe(true);
    expect(pairKeepsBidAsk("clp", "usd")).toBe(false);
    expect(pairKeepsBidAsk("uf", "clp")).toBe(false);
    expect(pairKeepsBidAsk("eur", "usd")).toBe(false);
    expect(pairKeepsBidAsk("usd", "zzz")).toBe(false);
    expect(pairBidAskOnOrBefore("usd", "clp", P)).toEqual({ date: P, bid: 990, ask: 1010, observed: true });
    expect(pairBidAskOnOrBefore("clp", "usd", P)).toBeNull();
    expect(pairBidAskOnOrBefore("uf", "clp", P)).toBeNull();
  });

  it("an inferred bid/ask row is not an observation", () => {
    db.prepare(`INSERT OR REPLACE INTO fx_daily_bid_ask (date, buy_clp_per_usd, sell_clp_per_usd, source) VALUES (?, 1010, 990, 'mid_spread_inferred')`).run(P2);
    const row = pairBidAskOnOrBefore("usd", "clp", P2);
    expect(row?.observed).toBe(false);
    expect(row?.date).toBe(P2);
    expect(row?.ask).toBeGreaterThan(row?.bid ?? Number.POSITIVE_INFINITY);
  });
});

describe("EUR/CLP today is the cross while EUR/USD has a quote of today", () => {
  it("crosses EUR/USD × USD/CLP of today, stamped with the older of the two dates; else reads the direct rate", () => {
    db.prepare(`INSERT OR REPLACE INTO eur_daily (date, clp_per_eur) VALUES (?, 1234)`).run(T);
    db.prepare(`INSERT OR REPLACE INTO fx_rates (base, quote, date, mid, source) VALUES ('eur', 'usd', ?, 1.1, 'test')`).run(T);
    db.prepare(`INSERT OR REPLACE INTO fx_daily (date, clp_per_usd) VALUES (?, 900)`).run(T);
    const both = pairRateOnOrBefore("eur", "clp", T, NOW);
    expect(both?.date).toBe(T);
    expect(both?.mid).toBeCloseTo(990, 9);

    db.prepare(`DELETE FROM fx_daily WHERE date = ?`).run(T);
    db.prepare(`INSERT OR REPLACE INTO fx_daily (date, clp_per_usd) VALUES (?, 800)`).run(Y);
    const older = pairRateOnOrBefore("eur", "clp", T, NOW);
    expect(older?.date).toBe(Y);
    expect(older?.mid).toBeCloseTo(880, 9);

    db.prepare(`DELETE FROM fx_rates WHERE base = 'eur' AND quote = 'usd' AND date = ?`).run(T);
    db.prepare(`INSERT OR REPLACE INTO fx_rates (base, quote, date, mid, source) VALUES ('eur', 'usd', ?, 1.1, 'test')`).run(Y);
    expect(pairRateOnOrBefore("eur", "clp", T, NOW)).toEqual({ date: T, mid: 1234 });

    db.prepare(`DELETE FROM fx_rates WHERE date >= '2100-01-01'`).run();
    db.prepare(`DELETE FROM fx_daily WHERE date >= '2100-01-01'`).run();
    db.prepare(`DELETE FROM eur_daily WHERE date >= '2100-01-01'`).run();
  });
});

describe("flows", () => {
  it("pesos into dollars convert at the buy rate, any other pair at the day's mid, never the bid or ask", () => {
    expect(convertFlow(1_010_000, "clp", "usd", P)).toBeCloseTo(1000, 9);
    expect(convertFlow(10, "usd", "clp", P)).toBeCloseTo(10_000, 9);
    expect(convertFlow(1, "uf", "clp", P)).toBeCloseTo(40_000, 9);
    expect(convertFlow(1, "uf", "usd", P)).toBeCloseTo(40, 9);
    expect(convertFlow(0, "usd", "clp", NONE)).toBe(0);
    expect(convertFlow(4, "usd", "usd", NONE)).toBe(4);
  });

  it("a missing rate is null (or a throw), a non-finite amount always throws", () => {
    expect(convertFlowOrNull(1000, "clp", "usd", NONE)).toBeNull();
    expect(convertFlowOrNull(1000, "usd", "clp", NONE)).toBeNull();
    expect(() => convertFlow(1000, "clp", "usd", NONE)).toThrow(`flow ${NONE}: no clp→usd rate on or before the date (1000 clp)`);
    expect(() => convertFlowOrNull(Number.NaN, "usd", "usd", P)).toThrow(`convertFlow ${P}: non-finite amount NaN`);
    expect(() => convertFlowOrNull(Number.POSITIVE_INFINITY, "usd", "clp", P)).toThrow("non-finite amount");
  });

  it("an event converts through its own leg: dollars in USD, a native leg in its currency, else the CLP leg", () => {
    expect(flowEventInUnit({ occurred_on: P, amt: -500_000, amt_usd: 480 }, "usd")).toBe(-480);
    expect(flowEventInUnit({ occurred_on: P, amt: 500_000, amt_usd: -480 }, "usd")).toBe(480);
    expect(flowEventInUnit({ occurred_on: P, amt: -500_000, amt_native: 450, native_currency: "eur" }, "eur")).toBe(-450);
    expect(flowEventInUnit({ occurred_on: P, amt: 1_010_000 }, "usd")).toBeCloseTo(1000, 9);
    expect(flowEventInUnit({ occurred_on: P, amt: 1_010_000, amt_usd: Number.NaN }, "usd")).toBeCloseTo(1000, 9);
    expect(flowEventInUnit({ occurred_on: P, amt: 0, amt_usd: 5 }, "usd")).toBe(0);
    expect(flowEventInUnit({ occurred_on: P, amt: 7, amt_native: 450, native_currency: "eur" }, "usd")).toBeCloseTo(7 / 1010, 12);
    expect(() => flowEventInUnit({ occurred_on: P, amt: Number.NaN }, "usd")).toThrow(`flow event ${P}: non-finite CLP amount NaN`);
  });

  it("names a flow's own leg: dollars as amt_usd, any other currency as amt_native", () => {
    expect(nativeFlowLeg(-3, "usd")).toEqual({ amt_usd: -3 });
    expect(nativeFlowLeg(-3, "eur")).toEqual({ amt_native: -3, native_currency: "eur" });
  });
});

describe("reference amounts", () => {
  it("rounds to 5 decimals keeping the sign", () => {
    expect(roundReferenceAmount(1.234567891)).toBe(1.23457);
    expect(roundReferenceAmount(-1.234567891)).toBe(-1.23457);
    expect(roundReferenceAmount(0)).toBe(0);
  });

  it("converts the size at the mid, always positive, and records a reference-rate warning", () => {
    clearFxConversionWarnings();
    expect(referenceAmountAtMid(-10, "usd", "clp", P)).toBe(10_000);
    expect(takeFxConversionWarnings()).toEqual([{ code: "reference_rate", date: P, context: "referenceAmountAtMid" }]);
    expect(referenceAmountAtMid(10, "usd", "clp", NONE)).toBeNull();
    expect(referenceAmountAtMid(0, "usd", "clp", NONE)).toBe(0);
    expect(referenceAmountAtMid(Number.NaN, "usd", "clp", P)).toBe(0);
    expect(referenceAmountAtMid(Number.POSITIVE_INFINITY, "usd", "clp", P)).toBe(0);
    clearFxConversionWarnings();
  });
});

describe("a flow or a reference amount of today reads the stored rate, never the live one", () => {
  // A weekday after every stored rate, at 15:00 in Santiago: the fx day is open and EUR/USD has no row
  // dated today, so the stored rate is the newest row and the live row (1.2) is a different number.
  const lastStored = (db.prepare(`SELECT MAX(date) AS d FROM fx_rates WHERE base = 'eur' AND quote = 'usd'`).get() as { d: string }).d;
  const instant = new Date(`${lastStored}T18:00:00Z`);
  do instant.setUTCDate(instant.getUTCDate() + 1);
  while (instant.getUTCDay() === 0 || instant.getUTCDay() === 6);
  const today = instant.toISOString().slice(0, 10);
  const storedMid = (db.prepare(`SELECT mid FROM fx_rates WHERE base = 'eur' AND quote = 'usd' ORDER BY date DESC LIMIT 1`).get() as { mid: number }).mid;

  beforeEach(() => {
    db.prepare(`DELETE FROM live_market_quotes WHERE kind = 'fx'`).run();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(instant);
    insertLiveMarketQuote({
      symbol: "EUR_USD",
      kind: "fx",
      value: 1.2,
      currency: null,
      session_ymd: today,
      previous_value: null,
      fetched_at: new Date().toISOString(),
    });
    clearAggregationCache();
  });

  afterEach(() => {
    vi.useRealTimers();
    clearAggregationCache();
  });

  it("a value of today converts at the live rate while a flow of today converts at the stored one", () => {
    expect(storedMid).not.toBe(1.2);
    expect(convertCurrency(100, "eur", "usd", today, { side: "mid" })).toBeCloseTo(120, 9);
    expect(convertFlow(100, "eur", "usd", today)).toBeCloseTo(100 * storedMid, 9);
    expect(convertFlowOrNull(100, "eur", "usd", today)).toBeCloseTo(100 * storedMid, 9);
  });

  it("a reference amount of today is sized at the stored mid, not the live one", () => {
    expect(referenceAmountAtMid(100, "eur", "usd", today)).toBe(roundReferenceAmount(100 * storedMid));
  });
});
