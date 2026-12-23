import fc from "fast-check";
import { afterAll, describe, expect, it } from "vitest";
import { db } from "./db.js";
import {
  FX_POINT_LOOKUPS_AFTER_WRITE,
  fxBidAskRowOnOrBefore,
  inferBidAskFromMid,
  materializeInferredBidAskForDate,
  upsertFxBidAskRow,
} from "./fxBidAsk.js";
import { clearFxConversionWarnings, takeFxConversionWarnings } from "./fxConversionWarnings.js";
import { clpToUsdAtDate } from "./flowMoneyAtDate.js";
import { pairBidAskOnOrBefore } from "./rates.js";
import { snapshotTables } from "./test/snapshotTables.js";

// One case does `DELETE FROM fx_daily_bid_ask WHERE date <= '2099-...'`, which wipes the whole
// table; snapshot both fx tables and restore in afterAll so other files sharing the DB aren't
// left with an empty bid-ask table.
const restoreTables = snapshotTables(["fx_daily", "fx_daily_bid_ask"]);
afterAll(() => restoreTables());

describe("fxBidAsk infer", () => {
  it("inferBidAskFromMid spreads around mid", () => {
    const { buy_clp_per_usd, sell_clp_per_usd } = inferBidAskFromMid(900);
    expect(buy_clp_per_usd).toBe(902);
    expect(sell_clp_per_usd).toBe(898);
    expect(buy_clp_per_usd).toBeGreaterThan(sell_clp_per_usd);
  });

  it("materializeInferredBidAskForDate writes mid_spread_inferred", () => {
    const date = "2099-08-01";
    db.prepare(`DELETE FROM fx_daily_bid_ask WHERE date = ?`).run(date);
    db.prepare(
      `INSERT INTO fx_daily (date, clp_per_usd) VALUES (?, ?)
       ON CONFLICT(date) DO UPDATE SET clp_per_usd = excluded.clp_per_usd`
    ).run(date, 800);
    const row = materializeInferredBidAskForDate(date);
    expect(row?.source).toBe("mid_spread_inferred");
    expect(row?.buy_clp_per_usd).toBe(802);
    db.prepare(`DELETE FROM fx_daily_bid_ask WHERE date = ?`).run(date);
    db.prepare(`DELETE FROM fx_daily WHERE date = ?`).run(date);
  });

  it("clpToUsd uses inferred buy without buy_rate_missing warning", () => {
    const date = "2099-08-02";
    db.prepare(`DELETE FROM fx_daily_bid_ask WHERE date <= ?`).run(date);
    db.prepare(
      `INSERT INTO fx_daily (date, clp_per_usd) VALUES (?, ?)
       ON CONFLICT(date) DO UPDATE SET clp_per_usd = excluded.clp_per_usd`
    ).run(date, 1000);
    clearFxConversionWarnings();
    const usd = clpToUsdAtDate(100_000, date);
    expect(usd).toBeCloseTo(100_000 / 1002, 5);
    expect(takeFxConversionWarnings()).toHaveLength(0);
    db.prepare(`DELETE FROM fx_daily_bid_ask WHERE date = ?`).run(date);
    db.prepare(`DELETE FROM fx_daily WHERE date = ?`).run(date);
  });

  it("clpToUsd preserves sign for withdrawals", () => {
    const date = "2099-08-04";
    upsertFxBidAskRow({
      date,
      buy_clp_per_usd: 1000,
      sell_clp_per_usd: 990,
      source: "test",
    });
    expect(clpToUsdAtDate(100_000, date)).toBeCloseTo(100, 5);
    expect(clpToUsdAtDate(-100_000, date)).toBeCloseTo(-100, 5);
    db.prepare(`DELETE FROM fx_daily_bid_ask WHERE date = ?`).run(date);
  });

  it("a conversion reads the stored buy rate and writes no bid/ask row", () => {
    const date = "2099-08-03";
    upsertFxBidAskRow({
      date,
      buy_clp_per_usd: 950,
      sell_clp_per_usd: 940,
      source: "test",
    });
    const rows = () => (db.prepare(`SELECT COUNT(*) AS n FROM fx_daily_bid_ask`).get() as { n: number }).n;
    const before = rows();
    expect(clpToUsdAtDate(95_000, "2099-08-05")).toBeCloseTo(100, 5);
    expect(pairBidAskOnOrBefore("usd", "clp", date)).toEqual({ date, bid: 940, ask: 950, observed: true });
    expect(rows()).toBe(before);
    db.prepare(`DELETE FROM fx_daily_bid_ask WHERE date = ?`).run(date);
  });

  it("no rate on or before the date: null, with no warning recorded", () => {
    clearFxConversionWarnings();
    expect(clpToUsdAtDate(100_000, "1900-01-01")).toBeNull();
    expect(takeFxConversionWarnings()).toHaveLength(0);
  });
});

describe("fxBidAskRowOnOrBefore after a write", () => {
  const days = ["2098-01-05", "2098-01-08", "2098-01-09", "2098-02-01"] as const;
  const clear = () => {
    db.prepare(`DELETE FROM fx_daily WHERE date LIKE '2098-%'`).run();
    db.prepare(`DELETE FROM fx_daily_bid_ask WHERE date LIKE '2098-%'`).run();
  };
  const setMid = (date: string, mid: number) =>
    db.prepare(`INSERT OR REPLACE INTO fx_daily (date, clp_per_usd) VALUES (?, ?)`).run(date, mid);
  /** Past the direct lookups: the next one reads the tables whole. */
  const spendDirectLookups = () => {
    for (let i = 0; i < FX_POINT_LOOKUPS_AFTER_WRITE; i++) fxBidAskRowOnOrBefore("2098-01-05");
  };
  afterAll(clear);

  it("the direct lookups and the tables read whole answer the same for any date", () => {
    clear();
    setMid(days[0], 900);
    upsertFxBidAskRow({ date: days[1], buy_clp_per_usd: 912, sell_clp_per_usd: 905, source: "manual" });
    setMid(days[2], 910);
    upsertFxBidAskRow({ date: days[2], buy_clp_per_usd: 700, sell_clp_per_usd: 690, source: "mid_spread_inferred" });
    setMid(days[3], 930);
    const anyDate = fc
      .integer({ min: Date.UTC(2097, 11, 25) / 86_400_000, max: Date.UTC(2098, 1, 10) / 86_400_000 })
      .map((d) => new Date(d * 86_400_000).toISOString().slice(0, 10));
    fc.assert(
      fc.property(fc.oneof(anyDate, fc.constantFrom("1900-01-01", ...days)), (date) => {
        setMid(days[3], 930); // a write: the next lookups are direct
        const direct = fxBidAskRowOnOrBefore(date);
        spendDirectLookups();
        expect(fxBidAskRowOnOrBefore(date)).toEqual(direct);
      })
    );
  });

  it("a rate written after the tables were read whole is served at once, and still once they are read again", () => {
    clear();
    setMid(days[0], 900);
    spendDirectLookups();
    expect(fxBidAskRowOnOrBefore(days[0])?.buy_clp_per_usd).toBe(902);
    setMid(days[0], 950);
    expect(fxBidAskRowOnOrBefore(days[0])?.buy_clp_per_usd).toBe(952);
    spendDirectLookups();
    expect(fxBidAskRowOnOrBefore(days[0])?.buy_clp_per_usd).toBe(952);
  });
});
