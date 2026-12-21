import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getAccountPositionMeta } from "./accountPosition.js";
import { newCacheDepNode, runInCacheDepNode } from "./cacheDependencies.js";
import { db } from "./db.js";
import { holdingPriceAt } from "./holdingPrices.js";
import { insertLiveMarketQuote } from "./liveMarketQuotesDb.js";
import { forgetOffHoursPricesSettingForTest, setOffHoursPricesSetting } from "./offHoursPrices.js";
import * as riskyNorrisProxyMtm from "./riskyNorrisProxyMtm.js";
import {
  rnBasketOffHoursLegs,
  rnOffHoursLegPrice,
  rnOfficialCuotaOffHoursRatio,
  rnTodayOffHours,
} from "./rnProxyOffHours.js";
import * as rnProxyValuationDay from "./rnProxyValuationDay.js";
import { declareTestInstrument } from "./test/instrumentFixtures.js";
import { snapshotTables } from "./test/snapshotTables.js";
import { basketReturnForHoldings, RISKY_NORRIS_PROXY_BUCKET } from "./watchlistComposite.js";

/**
 * Off-hours trades on the Risky Norris / APV proxy (docs/history/off-hours-proxy-plan.md): the basket's
 * off-hours legs, the ratio an official cuota is moved by, and the two today readers.
 */
const A = "VTRNOHA";
const B = "VTRNOHB";
const SERIES = "fintual_cert_risky_norris";

// December: New York = UTC−5. 2026-12-07 is a Monday; 2026-12-01 the composition anchor.
const ANCHOR = "2026-12-01";
const SESSION = "2026-12-07";
const MON_POST_TRADE = "2026-12-07T22:30:00.000Z"; // Mon 17:30 New York
const MON_EVENING = new Date("2026-12-07T23:00:00Z"); // Mon 18:00 New York
const MON_SESSION = new Date("2026-12-07T20:00:00Z"); // Mon 15:00 New York

const restoreTables = snapshotTables(["watchlist_composite_meta", "watchlist_composite_holdings"]);

function seedClose(ticker: string, tradeDate: string, close: number): void {
  db.prepare(`INSERT INTO equity_daily (ticker, trade_date, close, currency) VALUES (?, ?, ?, 'usd')`).run(
    ticker,
    tradeDate,
    close
  );
}

function seedQuote(
  ticker: string,
  value: number,
  session: "regular" | "post",
  sessionYmd: string,
  at: string
): void {
  insertLiveMarketQuote({
    symbol: ticker,
    kind: "equity",
    currency: "usd",
    value,
    session_ymd: sessionYmd,
    previous_value: null,
    fetched_at: at,
    price_session: session,
    traded_at: at,
  });
}

function restoreSetting(): void {
  db.prepare(`UPDATE display_settings SET off_hours_prices = 0, updated_at = NULL WHERE id = 1`).run();
  forgetOffHoursPricesSettingForTest();
}

beforeAll(() => {
  declareTestInstrument(A);
  declareTestInstrument(B);
  db.prepare(`DELETE FROM watchlist_composite_holdings WHERE bucket_slug = ?`).run(RISKY_NORRIS_PROXY_BUCKET);
  db.prepare(`DELETE FROM watchlist_composite_meta WHERE bucket_slug = ?`).run(RISKY_NORRIS_PROXY_BUCKET);
  db.prepare(
    `INSERT INTO watchlist_composite_meta (bucket_slug, fintual_managed_fund_id, composition_date,
       anchor_fund_unit_clp, anchor_basket_usd, anchor_fx_clp, last_sync_ymd)
     VALUES (?, 1, ?, 1000, 1, 900, ?)`
  ).run(RISKY_NORRIS_PROXY_BUCKET, ANCHOR, ANCHOR);
  const holding = db.prepare(
    `INSERT INTO watchlist_composite_holdings (bucket_slug, ticker, weight, synced_at) VALUES (?, ?, ?, ?)`
  );
  holding.run(RISKY_NORRIS_PROXY_BUCKET, A, 0.6, ANCHOR);
  holding.run(RISKY_NORRIS_PROXY_BUCKET, B, 0.4, ANCHOR);
});

beforeEach(() => {
  seedClose(A, ANCHOR, 100);
  seedClose(B, ANCHOR, 50);
  seedClose(A, SESSION, 110);
  seedClose(B, SESSION, 55);
  seedQuote(A, 121, "post", SESSION, MON_POST_TRADE);
});

afterEach(() => {
  db.prepare(`DELETE FROM live_market_quotes WHERE symbol IN (?, ?)`).run(A, B);
  db.prepare(`DELETE FROM equity_daily WHERE ticker IN (?, ?)`).run(A, B);
  restoreSetting();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

afterAll(() => {
  restoreTables();
  db.prepare(`DELETE FROM market_symbols WHERE ticker IN (?, ?)`).run(A, B);
});

// Base basket (session closes): 0,6·110/100 + 0,4·55/50 = 1,10; A at 121 after the close:
// 0,6·121/100 + 0,44 = 1,166, so the cuota moves by 1,166 / 1,10 = 1,06.
const RATIO = 1.166 / 1.1;

describe("the basket's off-hours legs", () => {
  it("are none with the setting off, and whatever reads them notes the setting", () => {
    const node = newCacheDepNode();
    const legs = runInCacheDepNode(node, () => rnBasketOffHoursLegs(MON_EVENING));
    expect(legs).toBeNull();
    expect(node.mode).toBe(true);
    expect(node.tickers.has(`${A}@OH`)).toBe(false);
  });

  it("are the traded legs' latest trades after the close, with the latest trade's session", () => {
    setOffHoursPricesSetting(true);
    const node = newCacheDepNode();
    const legs = runInCacheDepNode(node, () => rnBasketOffHoursLegs(MON_EVENING));
    expect(legs).not.toBeNull();
    expect([...legs!.prices]).toEqual([[A, 121]]);
    expect(legs!.session).toBe("post");
    expect(legs!.traded_at).toBe(MON_POST_TRADE);
    expect(node.mode).toBe(true);
    expect(node.tickers.has(`${A}@OH`)).toBe(true);
    expect(node.tickers.has(`${B}@OH`)).toBe(true);
  });

  it("are none in the regular session", () => {
    setOffHoursPricesSetting(true);
    expect(rnBasketOffHoursLegs(MON_SESSION)).toBeNull();
  });
});

describe("the official cuota's ratio", () => {
  it("is basket(off-hours legs) ÷ basket(the session's closes), untraded legs flat", () => {
    setOffHoursPricesSetting(true);
    const legs = rnBasketOffHoursLegs(MON_EVENING)!;
    expect(rnOfficialCuotaOffHoursRatio(legs, MON_EVENING)).toBeCloseTo(RATIO, 12);
  });

  it("takes the session's held print when its bar has not landed", () => {
    setOffHoursPricesSetting(true);
    db.prepare(`DELETE FROM equity_daily WHERE ticker = ? AND trade_date = ?`).run(A, SESSION);
    seedQuote(A, 110, "regular", SESSION, "2026-12-07T20:59:00.000Z");
    const legs = rnBasketOffHoursLegs(MON_EVENING)!;
    expect(rnOfficialCuotaOffHoursRatio(legs, MON_EVENING)).toBeCloseTo(RATIO, 12);
  });

  it("throws when the session has neither a bar nor a print (never another session's close)", () => {
    setOffHoursPricesSetting(true);
    db.prepare(`DELETE FROM equity_daily WHERE ticker = ? AND trade_date = ?`).run(B, SESSION);
    const legs = rnBasketOffHoursLegs(MON_EVENING)!;
    expect(() => rnOfficialCuotaOffHoursRatio(legs, MON_EVENING)).toThrow(/no VTRNOHB close for the session 2026-12-07/);
  });

  it("on a US holiday Chile works, reads the closes of the session before it", () => {
    setOffHoursPricesSetting(true);
    vi.spyOn(rnProxyValuationDay, "heldProxyValuationDayYmd").mockReturnValue("2026-11-26");
    seedClose(A, "2026-11-25", 100);
    seedClose(B, "2026-11-25", 50);
    const legs = rnBasketOffHoursLegs(MON_EVENING)!;
    // Base 0,6 + 0,4 = 1; moved 0,6·1,21 + 0,4 = 1,126.
    expect(rnOfficialCuotaOffHoursRatio(legs, MON_EVENING)).toBeCloseTo(1.126, 12);
  });
});

describe("the leg hook", () => {
  it("replaces the valuation day's leg only, never the anchor", () => {
    const holdings = [
      { ticker: A, weight: 0.6, synced_at: ANCHOR },
      { ticker: B, weight: 0.4, synced_at: ANCHOR },
    ];
    const legPrice = (t: string) => (t === A ? 121 : null);
    expect(basketReturnForHoldings(holdings, ANCHOR, SESSION, { now: MON_EVENING, legPrice })).toBeCloseTo(1.166, 12);
  });
});

describe("rnTodayOffHours", () => {
  it("hands the held proxy the legs and the official cuota the ratio", () => {
    setOffHoursPricesSetting(true);
    const proxy = rnTodayOffHours(MON_EVENING, true);
    expect(proxy?.kind).toBe("proxy");
    const official = rnTodayOffHours(MON_EVENING, false);
    expect(official?.kind).toBe("official");
    if (official?.kind === "official") expect(official.ratio).toBeCloseTo(RATIO, 12);
    expect(rnTodayOffHours(MON_SESSION, false)).toBeNull();
  });
});

describe("today's Risky Norris value", () => {
  let accountId: number;

  beforeAll(() => {
    const bucket = db
      .prepare(`SELECT id FROM asset_groups WHERE slug = 'fintual_risky_norris' OR slug LIKE '%__fintual_risky_norris' LIMIT 1`)
      .get() as { id: number };
    const key = "import:fintual|cert|key=vitest_rn_off_hours";
    accountId = Number(
      db
        .prepare(
          `INSERT INTO accounts (asset_group_id, name, notes, import_key, fund_series_key) VALUES (?, 'vitest rn off-hours', ?, ?, ?)`
        )
        .run(bucket.id, key, key, SERIES).lastInsertRowid
    );
    db.prepare(`INSERT INTO account_roles (account_id, role, param) VALUES (?, 'fintual_goal', 'vitest-rn-oh')`).run(accountId);
    db.prepare(
      `INSERT INTO movements (account_id, amount_minor, currency, occurred_on, note, units_delta) VALUES (?, 10000, 'clp', '2026-11-02', 'vitest-rn-oh', 10)`
    ).run(accountId);
    db.prepare(`INSERT INTO fund_unit_daily (series_key, day, unit_value, note) VALUES (?, ?, 1000, 'vitest-rn-oh')`).run(
      SERIES,
      SESSION
    );
  });

  afterAll(() => {
    db.prepare(`DELETE FROM movements WHERE account_id = ?`).run(accountId);
    db.prepare(`DELETE FROM accounts WHERE id = ?`).run(accountId);
    db.prepare(`DELETE FROM fund_unit_daily WHERE series_key = ? AND note = 'vitest-rn-oh'`).run(SERIES);
  });

  function atMondayEvening(): void {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(MON_EVENING);
  }

  it("with the setting off, is the official cuota as before, unmarked", () => {
    atMondayEvening();
    vi.spyOn(riskyNorrisProxyMtm, "shouldUseRiskyNorrisProxyMtm").mockReturnValue(false);
    const meta = getAccountPositionMeta(accountId, { asOfYmd: SESSION, now: MON_EVENING });
    expect(meta?.mark_value_clp).toBe(10000);
    expect(meta?.price_session).toBeUndefined();
    const px = holdingPriceAt({ kind: "fund", seriesKey: SERIES, quote: "clp" }, SESSION, { now: MON_EVENING });
    expect(px?.price).toBe(1000);
    expect(px?.session).toBeUndefined();
  });

  it("with the setting on, moves the official cuota by the ratio in both readers, marked", () => {
    atMondayEvening();
    setOffHoursPricesSetting(true);
    vi.spyOn(riskyNorrisProxyMtm, "shouldUseRiskyNorrisProxyMtm").mockReturnValue(false);
    const meta = getAccountPositionMeta(accountId, { asOfYmd: SESSION, now: MON_EVENING });
    expect(meta?.mark_value_clp).toBe(Math.round(10 * 1000 * RATIO * 100) / 100);
    expect(meta?.price_session).toBe("post");
    expect(meta?.price_traded_at).toBe(MON_POST_TRADE);
    const px = holdingPriceAt({ kind: "fund", seriesKey: SERIES, quote: "clp" }, SESSION, { now: MON_EVENING });
    expect(px?.price).toBeCloseTo(1000 * RATIO, 9);
    expect(px?.session).toBe("post");
  });

  it("with the held proxy showing, prices the basket with the legs instead of a ratio", () => {
    atMondayEvening();
    setOffHoursPricesSetting(true);
    vi.spyOn(riskyNorrisProxyMtm, "shouldUseRiskyNorrisProxyMtm").mockReturnValue(true);
    let legs: ((t: string) => number | null) | undefined;
    vi.spyOn(riskyNorrisProxyMtm, "riskyNorrisProxyCuotaForMtm").mockImplementation((_s, _n, _a, legPrice) => {
      legs = legPrice;
      return 1050;
    });
    const meta = getAccountPositionMeta(accountId, { asOfYmd: SESSION, now: MON_EVENING });
    expect(meta?.mark_value_clp).toBe(10500);
    expect(meta?.price_session).toBe("post");
    expect(legs?.(A)).toBe(121);
    expect(legs?.(B)).toBeNull();
  });

  it("leaves a past day alone", () => {
    atMondayEvening();
    setOffHoursPricesSetting(true);
    db.prepare(`INSERT INTO fund_unit_daily (series_key, day, unit_value, note) VALUES (?, '2026-12-04', 990, 'vitest-rn-oh')`).run(
      SERIES
    );
    vi.spyOn(riskyNorrisProxyMtm, "riskyNorrisProxyAppliesOnYmd").mockReturnValue(false);
    const meta = getAccountPositionMeta(accountId, { asOfYmd: "2026-12-04", now: MON_EVENING });
    expect(meta?.mark_value_clp).toBe(9900);
    expect(meta?.price_session).toBeUndefined();
  });
});

describe("rnOffHoursLegPrice", () => {
  it("answers a traded leg whatever the stored ticker's case", () => {
    const off = rnOffHoursLegPrice({ prices: new Map([[A, 121]]), session: "post", traded_at: MON_POST_TRADE });
    expect(off(A.toLowerCase())).toBe(121);
    expect(off(B)).toBeNull();
  });
});
