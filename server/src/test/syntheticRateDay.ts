import fc from "fast-check";
import { afterAll, beforeAll, expect } from "vitest";
import { clearAggregationCache } from "../cacheRegistry.js";
import { db } from "../db.js";
import type { ConvertSide, CurrencyCode } from "../rates.js";

// Rates of a day no real series reaches: 1901 is a past day for every clock, so `convertValue`
// reads the stored rate through its history-tier memo (the path a daily series takes) and a
// conversion never meets the live rate. The rows are this file's own; `afterAll` deletes them.
export const DAY = "1901-03-05";

export type Rates = {
  clpPerUsd: number;
  clpPerUf: number;
  clpPerEur: number;
  usdPerEur: number;
  /** Observed buy/sell on the day (buy >= sell), or null: the mid ± half the inferred spread. */
  bidAsk: { buy: number; sell: number } | null;
};

export const HALF_SPREAD = 2; // FX_BID_ASK_SPREAD_CLP (4) / 2, the pair's inferred spread

export function seed(r: Rates): void {
  db.transaction(() => {
    db.prepare(`DELETE FROM fx_daily_bid_ask WHERE date = ?`).run(DAY);
    db.prepare(`INSERT OR REPLACE INTO fx_daily (date, clp_per_usd) VALUES (?, ?)`).run(DAY, r.clpPerUsd);
    db.prepare(`INSERT OR REPLACE INTO uf_daily (date, clp_per_uf) VALUES (?, ?)`).run(DAY, r.clpPerUf);
    db.prepare(`INSERT OR REPLACE INTO eur_daily (date, clp_per_eur) VALUES (?, ?)`).run(DAY, r.clpPerEur);
    db.prepare(`INSERT OR REPLACE INTO fx_rates (base, quote, date, mid, source) VALUES ('eur', 'usd', ?, ?, 'property-test')`).run(
      DAY,
      r.usdPerEur
    );
    if (r.bidAsk) {
      db.prepare(
        `INSERT INTO fx_daily_bid_ask (date, buy_clp_per_usd, sell_clp_per_usd, source) VALUES (?, ?, ?, 'manual')`
      ).run(DAY, r.bidAsk.buy, r.bidAsk.sell);
    }
  })();
  // A conversion on a past day is memoized per (pair, side, day) in the history tier; production
  // writers drop it through the mark-input change log, a test seeding rows by hand drops it here.
  clearAggregationCache();
}

function cleanup(): void {
  db.prepare(`DELETE FROM fx_daily_bid_ask WHERE date = ?`).run(DAY);
  db.prepare(`DELETE FROM fx_daily WHERE date = ?`).run(DAY);
  db.prepare(`DELETE FROM uf_daily WHERE date = ?`).run(DAY);
  db.prepare(`DELETE FROM eur_daily WHERE date = ?`).run(DAY);
  db.prepare(`DELETE FROM fx_rates WHERE base = 'eur' AND quote = 'usd' AND date = ?`).run(DAY);
  clearAggregationCache();
}

/** Register in the test file: the rows are the file's own, removed when it ends. */
export function useSyntheticRateDay(): void {
  beforeAll(cleanup);
  afterAll(cleanup);
}

export const rate = (min: number, max: number) => fc.integer({ min: min * 100, max: max * 100 }).map((n) => n / 100);

// The observed buy/sell is drawn as offsets (in tenths of a peso) around the day's dollar mid.
export const ratesWithSpread: fc.Arbitrary<Rates> = fc
  .tuple(
    rate(300, 1500),
    rate(20_000, 60_000),
    rate(400, 1800),
    rate(0.5, 2),
    fc.option(fc.tuple(fc.integer({ min: 0, max: 400 }), fc.integer({ min: 0, max: 400 })), { nil: null })
  )
  .map(([clpPerUsd, clpPerUf, clpPerEur, usdPerEur, spread]) => ({
    clpPerUsd,
    clpPerUf,
    clpPerEur,
    usdPerEur,
    bidAsk: spread === null ? null : { sell: clpPerUsd - spread[0] / 10, buy: clpPerUsd + spread[1] / 10 },
  }));

export const CODES = ["clp", "usd", "uf", "eur"] as const;
export const SIDES: readonly ConvertSide[] = ["asset", "debt", "mid"];
export const code = fc.constantFrom<CurrencyCode>(...CODES);
export const qty = fc.integer({ min: 1, max: 10_000_000 }).map((n) => n / 100);

/** The dollar's sell (bid) and buy (ask) rate the day reads. */
export function usdBidAsk(r: Rates): { bid: number; ask: number } {
  return r.bidAsk ? { bid: r.bidAsk.sell, ask: r.bidAsk.buy } : { bid: r.clpPerUsd - HALF_SPREAD, ask: r.clpPerUsd + HALF_SPREAD };
}

export const close = (a: number, b: number, rel = 1e-9): void => {
  expect(Math.abs(a - b)).toBeLessThanOrEqual(rel * Math.max(Math.abs(a), Math.abs(b), 1e-12));
};


/** A conversion the day's rows must answer: a null here is a failed property, not a case to skip. */
export function must(value: number | null): number {
  if (value === null) throw new Error(`no conversion on ${DAY}: a rate the seeded rows cover is missing`);
  return value;
}
