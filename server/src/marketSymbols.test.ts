import { afterEach, describe, expect, it } from "vitest";
import { db } from "./db.js";
import { equityMarketKind, marketQuoteCurrency } from "./equityQuote.js";
import {
  marketSymbol,
  registerInstrument,
  requireMarketSymbol,
  setInstrumentIsin,
  tickersInUse,
  unregisteredTickersInUse,
  type InstrumentFacts,
} from "./marketSymbols.js";
import { DEMO_TICKERS } from "./demoData/market.js";
import { testPerson } from "./demoData/person.js";

const T = "ZZREGTEST.XX";
const facts = (over: Partial<InstrumentFacts> = {}): InstrumentFacts => ({
  quote_currency: "usd",
  market_kind: "nyse",
  exchange: null,
  name: "Registry test",
  instrument_type: "EQUITY",
  display_symbol: "ZZREGTEST",
  ...over,
});

afterEach(() => {
  db.prepare(`DELETE FROM equity_daily WHERE ticker = ?`).run(T);
  db.prepare(`DELETE FROM market_symbols WHERE ticker = ?`).run(T);
});

describe("the instrument registry", () => {
  it("throws for an unregistered ticker, whatever its suffix", () => {
    for (const t of [T, "ZZNOREG", "ZZNOREG.SN", "ZZNOREG.L", "ZZNOREG-USD"]) {
      expect(() => requireMarketSymbol(t)).toThrow(/not registered in market_symbols; run `npm run register:market-symbols/);
      expect(() => equityMarketKind(t)).toThrow(/not registered/);
      expect(() => marketQuoteCurrency(t)).toThrow(/not registered/);
    }
  });

  it("a registered row decides market, currency and display symbol", () => {
    registerInstrument(T.toLowerCase(), facts({ market_kind: "london" }), "declared");
    expect(equityMarketKind(T)).toBe("london");
    expect(marketQuoteCurrency(T)).toBe("usd");
    expect(requireMarketSymbol(T)).toMatchObject({ ticker: T, display_symbol: "ZZREGTEST", source: "declared" });
  });

  it("a row written outside registerInstrument is read at once (the rows are a database memo)", () => {
    expect(marketSymbol(T)).toBeNull();
    db.prepare(
      `INSERT INTO market_symbols (ticker, quote_currency, market_kind, isin, display_symbol, name, exchange, instrument_type, source, verified_at)
       VALUES (?, 'clp', 'santiago', NULL, 'ZZREGTEST', NULL, NULL, NULL, 'yahoo', '2026-11-10T00:00:00.000Z')`
    ).run(T);
    expect(marketSymbol(T)?.market_kind).toBe("santiago");
  });

  it("refuses to reframe a ticker with stored bars", () => {
    registerInstrument(T, facts(), "declared");
    db.prepare(`INSERT INTO equity_daily (ticker, trade_date, close, currency) VALUES (?, '2026-11-02', 10, 'usd')`).run(T);
    // Same facts again (a provider re-verifying it) is fine; a richer statement too.
    expect(registerInstrument(T, facts({ isin: "US00000000Z4" }), "yahoo").isin).toBe("US00000000Z4");
    expect(() => registerInstrument(T, facts({ market_kind: "london" }), "yahoo")).toThrow(/never reframe/);
    expect(() => registerInstrument(T, facts({ quote_currency: "clp" }), "yahoo")).toThrow(/never reframe/);
    expect(requireMarketSymbol(T).market_kind).toBe("nyse");
  });

  it("keeps a stored ISIN when a provider states none, and refuses an invalid one", () => {
    registerInstrument(T, facts({ isin: "us00000000z4" }), "declared");
    expect(requireMarketSymbol(T).isin).toBe("US00000000Z4");
    expect(registerInstrument(T, facts(), "yahoo").isin).toBe("US00000000Z4");
    expect(() => registerInstrument(T, facts({ isin: "US00000000Z5" }), "yahoo")).toThrow(/not a valid ISIN/);
    expect(setInstrumentIsin(T, "XS00000000Z8").after.isin).toBe("XS00000000Z8");
    expect(() => setInstrumentIsin(T, "XS00000000Z9")).toThrow(/not a valid ISIN/);
  });

  it("refuses a first registration whose currency is not the stored bars'", () => {
    db.prepare(`INSERT INTO equity_daily (ticker, trade_date, close, currency) VALUES (?, '2026-11-02', 10, 'clp')`).run(T);
    expect(() => registerInstrument(T, facts(), "yahoo")).toThrow(/1 equity_daily bar\(s\) in clp/);
    expect(marketSymbol(T)).toBeNull();
  });
});

describe("every ticker of the generated database is registered", () => {
  it("has a row for each ticker in use, the generator's declared", () => {
    expect(tickersInUse().length).toBeGreaterThan(0);
    expect(unregisteredTickersInUse()).toEqual([]);
    for (const t of testPerson("2026-11-10").brokerTickers) {
      const declared = DEMO_TICKERS.find((d) => d.ticker === t)!;
      expect(requireMarketSymbol(t)).toMatchObject({
        market_kind: declared.market_kind,
        quote_currency: declared.quote_currency,
        display_symbol: declared.display_symbol,
        isin: declared.isin ?? null,
      });
    }
  });
});
