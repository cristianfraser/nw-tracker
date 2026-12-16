import { describe, expect, it, vi, afterAll, afterEach } from "vitest";
import { snapshotTables } from "./test/snapshotTables.js";
import { db } from "./db.js";
import * as chileDate from "./chileDate.js";
import {
  APV_PROXY_NEGLIGIBLE_REL_DIFF,
  basketUsdForHoldings,
  loadCompositeHoldings,
  RISKY_NORRIS_PROXY_BUCKET,
  type CompositeHolding,
} from "./watchlistComposite.js";
import {
  fintualGlobalSyncSettledForChileDay,
  inPendingCuotaProxyHold,
  riskyNorrisProxyAppliesOnYmd,
  riskyNorrisProxyCuotaForMtm,
  shouldUseRiskyNorrisProxyMtm,
} from "./riskyNorrisProxyMtm.js";
import * as marketHolidays from "./marketHolidays.js";
import * as marketSession from "./marketSession.js";

const realMarketWallClock = marketSession.marketWallClock;
const realIsMarketTradingDay = marketSession.isMarketTradingDay;
const realIsBeforeMarketOpen = marketSession.isBeforeMarketOpen;
import * as fintualPublishDate from "./fintualPublishDate.js";
import * as fintualFundUnitDaily from "./fintualFundUnitDaily.js";
import * as fintualCertV2Reconcile from "./fintualCertV2Reconcile.js";
import * as globalSyncState from "./globalSyncState.js";
import * as watchlistComposite from "./watchlistComposite.js";
import { newCacheDepNode, runInCacheDepNode } from "./cacheDependencies.js";
import { stubObservadoWindowFrom09 } from "./test/observadoWindowStub.js";
import { holdingPriceAt } from "./holdingPrices.js";

const TEST_BUCKET = RISKY_NORRIS_PROXY_BUCKET;
const COMPOSITION_DATE = "2026-06-20";
const APV = "fintual_cert_apv_a";

/** The series' latest published cuota day — what the pending-cuota hold reads. */
function stubLatestPublished(ymd: string | null) {
  vi.spyOn(fintualFundUnitDaily, "latestPublishedFintualCuotaDay").mockReturnValue(ymd);
}

const HOLDINGS: CompositeHolding[] = [
  { ticker: "SPY", weight: 0.6, synced_at: COMPOSITION_DATE },
  { ticker: "AAPL", weight: 0.4, synced_at: COMPOSITION_DATE },
];

afterEach(() => {
  vi.restoreAllMocks();
});

/** The calibration tests write the proxy basket under its real bucket; put it back. */
const restoreCompositeTables = snapshotTables(["watchlist_composite_meta", "watchlist_composite_holdings"]);
afterAll(() => restoreCompositeTables());

/** Basket of the Vitest person's two stocks, anchored on COMPOSITION_DATE. */
function seedProxyMeta(anchorApv: number | null): void {
  const anchorBasket = basketUsdForHoldings(HOLDINGS, COMPOSITION_DATE, { preferLive: false });
  const fxRow = db
    .prepare(`SELECT clp_per_usd FROM fx_daily WHERE date <= ? ORDER BY date DESC LIMIT 1`)
    .get(COMPOSITION_DATE) as { clp_per_usd: number };

  db.prepare(`DELETE FROM watchlist_composite_holdings WHERE bucket_slug = ?`).run(TEST_BUCKET);
  db.prepare(`DELETE FROM watchlist_composite_meta WHERE bucket_slug = ?`).run(TEST_BUCKET);
  db.prepare(
    `INSERT INTO watchlist_composite_meta (
       bucket_slug, fintual_managed_fund_id, composition_date,
       anchor_fund_unit_clp, anchor_apv_fund_unit_clp, anchor_basket_usd, anchor_fx_clp, last_sync_ymd
     ) VALUES (?, 4, ?, 4000, ?, ?, ?, ?)`
  ).run(TEST_BUCKET, COMPOSITION_DATE, anchorApv, anchorBasket, fxRow.clp_per_usd, COMPOSITION_DATE);
  for (const h of HOLDINGS) {
    db.prepare(
      `INSERT INTO watchlist_composite_holdings (bucket_slug, ticker, weight, synced_at)
       VALUES (?, ?, ?, ?)`
    ).run(TEST_BUCKET, h.ticker, h.weight, h.synced_at);
  }
}

describe("shouldUseRiskyNorrisProxyMtm", () => {
  // shouldUseRiskyNorrisProxyMtm / inChileHolidayProxyHold call sibling exports
  // (fintualGlobalSyncSettledForChileDay) directly, so we drive "settled" through its leaf
  // dependencies in other modules — ESM intra-module spies do not intercept internal calls.

  // Makes fintualGlobalSyncSettledForChileDay return `settled` for every day.
  function stubSettled(settled: boolean) {
    vi.spyOn(fintualPublishDate, "fintualPollDayCaughtUp").mockReturnValue(settled);
    vi.spyOn(fintualCertV2Reconcile, "fintualCertV2PollReconciled").mockReturnValue(settled);
  }

  // Makes fintualGlobalSyncSettledForChileDay return true ONLY for `settledYmd` — the evening
  // poll landed that day's cuota and nothing later exists yet.
  function stubSettledForDay(settledYmd: string) {
    vi.spyOn(fintualPublishDate, "fintualPollDayCaughtUp").mockImplementation(
      (pollYmd: string) => pollYmd === settledYmd
    );
    vi.spyOn(fintualCertV2Reconcile, "fintualCertV2PollReconciled").mockReturnValue(true);
    stubLatestPublished(settledYmd);
  }

  function stubNyClock(ymd: string, hour: number, minute = 0) {
    vi.spyOn(marketSession, "marketWallClock").mockImplementation((market, now) =>
      market === "nyse" ? {
        ymd,
        year: Number(ymd.slice(0, 4)),
        month: Number(ymd.slice(5, 7)),
        day: Number(ymd.slice(8, 10)),
        hour,
        minute,
        weekday: 1,
      } : realMarketWallClock(market, now)
    );
  }

  function stubNyseTrading(trading: boolean) {
    vi.spyOn(marketSession, "isMarketTradingDay").mockImplementation((market, ymd) => (market === "nyse" ? trading : realIsMarketTradingDay(market, ymd)));
    stubNyClock("2026-06-29", 10);
  }

  // The gate never reads the Chile calendar day (see fintualGlobalSyncSettledForChileDay);
  // the stub documents which Chile day each scenario sits on.
  function stubToday(ymd: string) {
    vi.spyOn(chileDate, "chileCalendarTodayYmd").mockReturnValue(ymd);
  }

  it("reports the basket tickers and the dollar even when it decides against the proxy", () => {
    // An APV mark cached while the gate said no (pre-open, settled) must go with the next tick.
    vi.spyOn(watchlistComposite, "listCompositeConstituentTickers").mockReturnValue(["SPY", "VEA"]);
    stubSettled(true);
    stubLatestPublished("2026-06-30");
    stubNyseTrading(true);
    const node = newCacheDepNode();
    expect(runInCacheDepNode(node, () => shouldUseRiskyNorrisProxyMtm(APV))).toBe(false);
    expect([...node.tickers].sort()).toEqual(["SPY", "VEA"]);
    expect(node.fx.has("USD_CLP")).toBe(true);
  });

  it("is true on a US holiday Chile works until that day's own cuota lands (fx-only day)", () => {
    stubSettled(false);
    stubLatestPublished("2026-06-26"); // Friday's cuota is in; Monday's is not
    stubNyseTrading(false); // Mon 2026-06-29 in New York, no session
    stubObservadoWindowFrom09(); // the real clock is past 2026-06-29: the day has its own fx
    vi.spyOn(marketHolidays, "isChileBusinessDay").mockReturnValue(true);
    expect(shouldUseRiskyNorrisProxyMtm(APV, new Date())).toBe(true);
    stubLatestPublished("2026-06-29"); // Monday's evening cuota
    expect(shouldUseRiskyNorrisProxyMtm(APV, new Date())).toBe(false);
  });

  it("is false when NYSE is not trading and Chile does not work either", () => {
    stubSettled(false);
    stubLatestPublished("2026-06-26");
    stubNyseTrading(false);
    vi.spyOn(marketHolidays, "isChileBusinessDay").mockImplementation((ymd: string) => ymd === "2026-06-26");
    expect(shouldUseRiskyNorrisProxyMtm(APV, new Date())).toBe(false);
  });

  it("values Thanksgiving through the proxy, from its first fx prints until its cuota lands", () => {
    // 2026-11-26 (Thu): NYSE closed, Chile works. Fintual's cuota for the day carries Wednesday's
    // US closes at Thursday's observado, so it moves by the fx alone; the proxy follows it.
    // Chile UTC−3, New York EST UTC−5.
    expect(marketSession.isMarketTradingDay("nyse", "2026-11-26")).toBe(false);
    expect(marketHolidays.isChileBusinessDay("2026-11-26")).toBe(true);
    stubSettledForDay("2026-11-25");
    stubObservadoWindowFrom09();
    const probes: [string, boolean][] = [
      ["2026-11-26T03:30:00Z", false], // Thu 00:30 Chile, New York still on Wednesday's settled session
      ["2026-11-26T06:00:00Z", false], // Thu 03:00 Chile: no fx of its own yet, Wednesday's cuota is right
      ["2026-11-26T12:05:00Z", true], // Thu 09:05 Chile: the fx window has prints
      ["2026-11-26T15:00:00Z", true], // Thu 12:00 Chile
      ["2026-11-26T23:00:00Z", true], // Thu 20:00 Chile, the cuota not in yet
      ["2026-11-27T12:00:00Z", true], // Fri 09:00 Chile, pre-open: Thursday's value still held
    ];
    for (const [iso, expected] of probes) {
      expect(shouldUseRiskyNorrisProxyMtm(APV, new Date(iso)), iso).toBe(expected);
    }
    expect(riskyNorrisProxyAppliesOnYmd(APV, "2026-11-25")).toBe(false);
    expect(riskyNorrisProxyAppliesOnYmd(APV, "2026-11-26")).toBe(true);
    // Thursday's evening cuota lands: the official bar takes over, the morning after too.
    stubSettledForDay("2026-11-26");
    expect(shouldUseRiskyNorrisProxyMtm(APV, new Date("2026-11-26T23:00:00Z"))).toBe(false);
    expect(shouldUseRiskyNorrisProxyMtm(APV, new Date("2026-11-27T12:00:00Z"))).toBe(false);
    expect(riskyNorrisProxyAppliesOnYmd(APV, "2026-11-26")).toBe(false);
  });

  it("is false on a normal business day once the Fintual evening sync is settled", () => {
    stubSettled(true);
    stubLatestPublished("2026-06-30");
    stubNyseTrading(true);
    stubToday("2026-06-30"); // Tue, business day
    vi.spyOn(marketHolidays, "isChileBusinessDay").mockReturnValue(true);
    expect(shouldUseRiskyNorrisProxyMtm(APV, new Date())).toBe(false);
  });

  it("is true during the session on a Chile holiday — overrides the flat settled cuota", () => {
    // Fintual published a flat carry cuota for the holiday (settled for 06-29), but the first
    // cuota that can reflect the session is Tuesday's, and that evening has not happened.
    stubSettledForDay("2026-06-29");
    stubNyseTrading(true);
    stubToday("2026-06-29"); // Mon, Chile holiday
    vi.spyOn(marketHolidays, "isChileBusinessDay").mockImplementation((ymd: string) => ymd !== "2026-06-29");
    vi.spyOn(marketSession, "isBeforeMarketOpen").mockImplementation((market, now) => (market === "nyse" ? false : realIsBeforeMarketOpen(market, now)));
    expect(shouldUseRiskyNorrisProxyMtm(APV, new Date())).toBe(true);
  });

  it("does not hold before NYSE open on the holiday itself (last official cuota shown)", () => {
    stubSettledForDay("2026-06-29");
    stubNyseTrading(true);
    stubToday("2026-06-29");
    vi.spyOn(marketHolidays, "isChileBusinessDay").mockImplementation((ymd: string) => ymd !== "2026-06-29");
    vi.spyOn(marketSession, "isBeforeMarketOpen").mockImplementation((market, now) => (market === "nyse" ? true : realIsBeforeMarketOpen(market, now)));
    expect(shouldUseRiskyNorrisProxyMtm(APV, new Date())).toBe(false);
  });

  // Chile runs ahead of New York (1h since Chile's 2026-09-06 spring-forward, 2h once New York
  // falls back): between Chile midnight and New York midnight the Chile day has rolled but the
  // session has not. 2026-09-11 00:00–01:00 Chile re-armed the proxy against the settled 09-10
  // cuota (APV +286k) and snapped back at 01:00. These scenarios use real instants — the session
  // engine's helpers call each other inside their module, so a namespace spy on marketWallClock
  // would not reach isBeforeMarketOpen.
  it("keeps the official cuota in the Chile-midnight gap after a settled evening (business day)", () => {
    stubSettledForDay("2026-09-10"); // Thu evening poll landed the 09-10 cuota; no 09-11 poll yet
    const now = new Date("2026-09-11T03:09:00Z"); // Chile Fri 00:09 (UTC−3), New York Thu 23:09 (EDT)
    expect(chileDate.chileWallClockAt(now).ymd).toBe("2026-09-11");
    expect(marketSession.marketWallClock("nyse", now).ymd).toBe("2026-09-10");
    expect(marketSession.isBeforeMarketOpen("nyse", now)).toBe(false);
    expect(shouldUseRiskyNorrisProxyMtm(APV, now)).toBe(false);
  });

  it("keeps the official cuota in the Chile-midnight gap into a weekend (Friday session, settled)", () => {
    // Saturday 00:30 Chile = Friday 23:30 New York. Friday is a Chile business day whose cuota
    // settled at the evening poll; the Chile-day-is-Saturday framing used to take the holiday
    // hold and show the Friday EOD proxy for the hour.
    stubSettledForDay("2026-09-11");
    const now = new Date("2026-09-12T03:30:00Z");
    expect(chileDate.chileWallClockAt(now).ymd).toBe("2026-09-12");
    expect(marketHolidays.isChileBusinessDay("2026-09-12")).toBe(false);
    expect(marketSession.marketWallClock("nyse", now).ymd).toBe("2026-09-11");
    expect(inPendingCuotaProxyHold(APV, now)).toBe(false);
    expect(shouldUseRiskyNorrisProxyMtm(APV, now)).toBe(false);
  });

  it("re-arms at the next NYSE open, not at Chile midnight", () => {
    stubSettledForDay("2026-09-10");
    const preOpen = new Date("2026-09-11T13:29:00Z"); // Fri 09:29 New York
    expect(marketSession.isBeforeMarketOpen("nyse", preOpen)).toBe(true);
    expect(shouldUseRiskyNorrisProxyMtm(APV, preOpen)).toBe(false);
    const open = new Date("2026-09-11T13:30:00Z"); // Fri 09:30 New York: the 09-10 settle no longer covers the session
    expect(marketSession.isBeforeMarketOpen("nyse", open)).toBe(false);
    expect(shouldUseRiskyNorrisProxyMtm(APV, open)).toBe(true);
  });

  it("keeps the holiday hold across the Chile-midnight gap while New York is on the holiday session", () => {
    // Chile holiday Tue 2026-12-08 (NYSE trading; Chile UTC−3 vs New York EST UTC−5 = 2h gap):
    // the flat carry cuota settled that evening, but the held proxy must survive Wed 00:30 Chile
    // (= Tue 22:30 New York) until Wednesday's open.
    stubSettledForDay("2026-12-08"); // the holiday's flat carry settled; Wednesday's cuota cannot exist yet
    vi.spyOn(marketHolidays, "isChileBusinessDay").mockImplementation(
      (ymd: string) => ymd !== "2026-12-08"
    );
    const now = new Date("2026-12-09T03:30:00Z");
    expect(chileDate.chileWallClockAt(now).ymd).toBe("2026-12-09");
    expect(marketSession.marketWallClock("nyse", now).ymd).toBe("2026-12-08");
    expect(marketSession.isMarketTradingDay("nyse", "2026-12-08")).toBe(true);
    expect(inPendingCuotaProxyHold(APV, now)).toBe(true);
    expect(shouldUseRiskyNorrisProxyMtm(APV, now)).toBe(true);
  });

  it("holds Friday's close through the weekend after a Friday holiday until Monday's cuota lands", () => {
    // Fiestas Patrias 2026-09-18 (Fri, NYSE open; Chile UTC−3, New York EDT UTC−4). Fintual
    // forward-published flat carries for 09-18..20; only Monday's cuota can reflect Friday.
    // Until 2026-09-17 the hold ended at New York midnight and the weekend showed the carries.
    stubSettledForDay("2026-09-20"); // last (forward-published) cuota; Monday not polled yet
    expect(marketHolidays.isChileBusinessDay("2026-09-18")).toBe(false);
    expect(marketSession.isMarketTradingDay("nyse", "2026-09-18")).toBe(true);
    const probes: [string, boolean][] = [
      ["2026-09-18T12:00:00Z", false], // Fri 09:00 Chile, pre-open: last official cuota
      ["2026-09-18T14:00:00Z", true], // Fri 11:00 Chile: live session
      ["2026-09-18T21:00:00Z", true], // Fri 18:00 Chile: held close
      ["2026-09-19T03:30:00Z", true], // Sat 00:30 Chile, New York still on Friday
      ["2026-09-19T18:00:00Z", true], // Sat 15:00 Chile
      ["2026-09-20T18:00:00Z", true], // Sun 15:00 Chile
      ["2026-09-21T05:00:00Z", true], // Mon 02:00 Chile, pre-open
      ["2026-09-21T14:00:00Z", true], // Mon 11:00 Chile: live session
    ];
    for (const [iso, expected] of probes) {
      expect(shouldUseRiskyNorrisProxyMtm(APV, new Date(iso)), iso).toBe(expected);
    }
    // Monday's evening poll lands the first cuota that saw Friday's session.
    stubSettledForDay("2026-09-21");
    expect(inPendingCuotaProxyHold(APV, new Date("2026-09-21T05:00:00Z"))).toBe(false);
    expect(shouldUseRiskyNorrisProxyMtm(APV, new Date("2026-09-21T23:00:00Z"))).toBe(false); // Mon 20:00 Chile
  });

  it("values every day of a held block through the proxy until the catch-up cuota is applied (historical marks)", () => {
    stubLatestPublished("2026-09-20"); // forward-published flat carries through Sunday; Monday not polled
    expect(riskyNorrisProxyAppliesOnYmd(APV, "2026-09-17")).toBe(false); // Thu: business day, official bar
    expect(riskyNorrisProxyAppliesOnYmd(APV, "2026-09-18")).toBe(true); // Fri holiday: flat carry ≠ session
    expect(riskyNorrisProxyAppliesOnYmd(APV, "2026-09-19")).toBe(true); // Sat: reflects Friday's session
    expect(riskyNorrisProxyAppliesOnYmd(APV, "2026-09-20")).toBe(true); // Sun
    expect(riskyNorrisProxyAppliesOnYmd(APV, "2026-09-21")).toBe(true); // Mon: its own cuota is not in either
    // A normal weekend after a Chile business day reads the official bars.
    expect(riskyNorrisProxyAppliesOnYmd(APV, "2026-09-12")).toBe(false);
    // Monday's evening poll applies the catch-up cuota: the block reverts to the official bars.
    stubLatestPublished("2026-09-21");
    for (const ymd of ["2026-09-18", "2026-09-19", "2026-09-20", "2026-09-21"]) {
      expect(riskyNorrisProxyAppliesOnYmd(APV, ymd), ymd).toBe(false);
    }
  });

  it("keeps historical held blocks on the official bars while today's positions do not reconcile", () => {
    // 2026-09-21 12:30: the Reserva retiro's «Pagamos» transfer sold cuotas before the evening
    // poll re-signed, so the live settled check (caught-up + reconcile) answered false for every
    // day it was asked about — and the per-date hold then re-valued 2025-05-01 (a Chile holiday
    // NYSE traded) through today's basket, whose SPYM had no 2025 bar: a 500 on every daily view.
    stubLatestPublished("2026-09-20");
    vi.spyOn(fintualPublishDate, "fintualPollDayCaughtUp").mockReturnValue(false);
    vi.spyOn(fintualCertV2Reconcile, "fintualCertV2PollReconciled").mockReturnValue(false);
    expect(fintualGlobalSyncSettledForChileDay("2025-05-02")).toBe(false); // the live check is unsettled…
    expect(riskyNorrisProxyAppliesOnYmd(APV, "2025-05-01")).toBe(false); // …but a 2025 block is long applied
    expect(riskyNorrisProxyAppliesOnYmd(APV, "2025-09-18")).toBe(false); // Thu holiday, NYSE open, catch-up Mon 09-22
    // The current block still holds: its catch-up cuota (Monday's) is not applied yet.
    expect(riskyNorrisProxyAppliesOnYmd(APV, "2026-09-18")).toBe(true);
    expect(riskyNorrisProxyAppliesOnYmd(APV, "2026-09-20")).toBe(true);
    // A series with no published cuota at all is not one Fintual publishes: nothing is pending.
    stubLatestPublished(null);
    expect(riskyNorrisProxyAppliesOnYmd(APV, "2026-09-18")).toBe(false);
  });

  it("holds a business day's close past midnight and the next morning while its cuota is late", () => {
    // 2026-11-24 (Tue, Chile business day; Chile UTC−3, New York EST UTC−5): Fintual published no
    // cuota that evening. Wednesday 00:30 read Tuesday's proxy against Monday's official bar and
    // showed Tuesday's move as Wednesday's; from New York midnight the proxy turned off and the
    // move left the screen until the open.
    stubSettledForDay("2026-11-23"); // Monday's cuota is the latest published
    const probes: [string, boolean][] = [
      ["2026-11-24T12:00:00Z", false], // Tue 09:00 Chile, pre-open: Monday's cuota
      ["2026-11-24T15:00:00Z", true], // Tue 12:00 Chile: live session
      ["2026-11-25T03:30:00Z", true], // Wed 00:30 Chile, New York still on Tuesday
      ["2026-11-25T08:00:00Z", true], // Wed 05:00 Chile, pre-open: Tuesday's close is still held
      ["2026-11-25T15:00:00Z", true], // Wed 12:00 Chile: live session
    ];
    for (const [iso, expected] of probes) {
      expect(shouldUseRiskyNorrisProxyMtm(APV, new Date(iso)), iso).toBe(expected);
    }
    // Yesterday is valued through the same proxy, so Wednesday's day P/L is its own.
    expect(riskyNorrisProxyAppliesOnYmd(APV, "2026-11-23")).toBe(false);
    expect(riskyNorrisProxyAppliesOnYmd(APV, "2026-11-24")).toBe(true);
    // Tuesday's cuota lands on Wednesday morning: Tuesday reads its official bar, pre-open too.
    stubSettledForDay("2026-11-24");
    expect(riskyNorrisProxyAppliesOnYmd(APV, "2026-11-24")).toBe(false);
    expect(shouldUseRiskyNorrisProxyMtm(APV, new Date("2026-11-25T08:00:00Z"))).toBe(false);
  });

  it("does not hold on a normal weekend (Friday was a Chile business day)", () => {
    stubSettledForDay("2026-09-11");
    expect(shouldUseRiskyNorrisProxyMtm(APV, new Date("2026-09-12T18:00:00Z"))).toBe(false); // Sat 15:00 Chile
    expect(shouldUseRiskyNorrisProxyMtm(APV, new Date("2026-09-13T18:00:00Z"))).toBe(false); // Sun 15:00 Chile
  });
});

describe("inPendingCuotaProxyHold", () => {
  function stubSettled(settled: boolean) {
    vi.spyOn(fintualPublishDate, "fintualPollDayCaughtUp").mockReturnValue(settled);
    vi.spyOn(fintualCertV2Reconcile, "fintualCertV2PollReconciled").mockReturnValue(settled);
  }
  function stubNyYmd(ymd: string) {
    vi.spyOn(marketSession, "marketWallClock").mockImplementation((market, now) =>
      market === "nyse" ? {
        ymd,
        year: Number(ymd.slice(0, 4)),
        month: Number(ymd.slice(5, 7)),
        day: Number(ymd.slice(8, 10)),
        hour: 8,
        minute: 0,
        weekday: 2,
      } : realMarketWallClock(market, now)
    );
  }

  it("keeps the proxy pre-open the morning after a holiday (prior session was a Chile holiday)", () => {
    stubSettled(false);
    stubLatestPublished("2026-06-29"); // the holiday's flat carry
    vi.spyOn(chileDate, "chileCalendarTodayYmd").mockReturnValue("2026-06-30"); // Tue business
    vi.spyOn(marketHolidays, "isChileBusinessDay").mockImplementation(
      (ymd: string) => ymd !== "2026-06-29"
    );
    stubNyYmd("2026-06-30");
    vi.spyOn(marketSession, "isBeforeMarketOpen").mockImplementation((market, now) => (market === "nyse" ? true : realIsBeforeMarketOpen(market, now)));
    expect(inPendingCuotaProxyHold(APV, new Date())).toBe(true);
  });

  it("does not hold pre-open on a normal morning (prior session was a business day)", () => {
    stubSettled(false);
    stubLatestPublished("2026-06-29");
    vi.spyOn(chileDate, "chileCalendarTodayYmd").mockReturnValue("2026-06-30");
    vi.spyOn(marketHolidays, "isChileBusinessDay").mockReturnValue(true);
    stubNyYmd("2026-06-30");
    vi.spyOn(marketSession, "isBeforeMarketOpen").mockImplementation((market, now) => (market === "nyse" ? true : realIsBeforeMarketOpen(market, now)));
    expect(inPendingCuotaProxyHold(APV, new Date())).toBe(false);
  });

  it("stops holding once the post-holiday business day's cuota is published", () => {
    stubSettled(true);
    stubLatestPublished("2026-06-30");
    vi.spyOn(chileDate, "chileCalendarTodayYmd").mockReturnValue("2026-06-30");
    vi.spyOn(marketHolidays, "isChileBusinessDay").mockImplementation(
      (ymd: string) => ymd !== "2026-06-29"
    );
    stubNyYmd("2026-06-30");
    vi.spyOn(marketSession, "isBeforeMarketOpen").mockImplementation((market, now) => (market === "nyse" ? true : realIsBeforeMarketOpen(market, now)));
    expect(inPendingCuotaProxyHold(APV, new Date())).toBe(false);
  });
});

describe("riskyNorrisProxyCuotaForMtm APV calibration", () => {
  it("scales taxable proxy for APV when anchor spread exceeds threshold", () => {
    vi.spyOn(chileDate, "chileCalendarTodayYmd").mockReturnValue(COMPOSITION_DATE);
    seedProxyMeta(4200);
    expect(loadCompositeHoldings(TEST_BUCKET)).toHaveLength(2);

    const now = new Date("2026-06-20T18:00:00Z"); // Saturday: held session = Friday 06-19
    const rnPx = riskyNorrisProxyCuotaForMtm("fintual_cert_risky_norris", now);
    const apvPx = riskyNorrisProxyCuotaForMtm("fintual_cert_apv_a", now);
    expect(rnPx).toBeGreaterThan(0);
    expect(apvPx / rnPx).toBeCloseTo(4200 / 4000, 4);
    expect(Math.abs(4200 / 4000 - 1)).toBeGreaterThan(APV_PROXY_NEGLIGIBLE_REL_DIFF);
  });

  it("uses shared proxy for APV when anchor spread is negligible", () => {
    vi.spyOn(chileDate, "chileCalendarTodayYmd").mockReturnValue(COMPOSITION_DATE);
    seedProxyMeta(4002);
    const now = new Date("2026-06-20T18:00:00Z");
    const apvPx = riskyNorrisProxyCuotaForMtm("fintual_cert_apv_a", now);
    const rnPx = riskyNorrisProxyCuotaForMtm("fintual_cert_risky_norris", now);
    expect(apvPx).toBeCloseTo(rnPx, 6);
  });
});

describe("riskyNorrisProxyCuotaForMtm valuation day", () => {
  it("values a US holiday Chile works on the day itself, not the last session (fx leg moves)", () => {
    // Thanksgiving 2026-11-26, 12:00 Chile: the basket's EOD reads resolve on or before the
    // holiday (Wednesday's closes) and the fx leg is the holiday's observado frame.
    seedProxyMeta(null);
    vi.spyOn(chileDate, "chileCalendarTodayYmd").mockReturnValue("2026-11-26");
    stubObservadoWindowFrom09();
    const spy = vi.spyOn(watchlistComposite, "proxyClpFromMeta").mockReturnValue(4100);
    const now = new Date("2026-11-26T15:00:00Z");
    expect(riskyNorrisProxyCuotaForMtm("fintual_cert_risky_norris", now)).toBe(4100);
    expect(spy).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), "2026-11-26", {
      preferLive: false,
      now,
    });
    // Friday before the open holds Thursday's value; a historical weekend after it reads Friday.
    riskyNorrisProxyCuotaForMtm("fintual_cert_risky_norris", new Date("2026-11-27T12:00:00Z"));
    expect(spy.mock.lastCall?.[2]).toBe("2026-11-26");
    riskyNorrisProxyCuotaForMtm("fintual_cert_risky_norris", now, "2026-11-29");
    expect(spy.mock.lastCall?.[2]).toBe("2026-11-27");
  });
});

describe("fintualGlobalSyncSettledForChileDay", () => {
  it("asks the poll-day predicate about the day it was given, not the clock", () => {
    // The state is stubbed: read from disk, a run with no Fintual poll on record passes nulls,
    // which `expect.anything()` rejects (the test then failed only on some machines and days).
    vi.spyOn(globalSyncState, "loadGlobalSyncState").mockReturnValue({
      fintualLastAppliedPublishYmd: "2026-09-10",
      fintualLastAppliedSig: "sig",
    });
    vi.spyOn(fintualPublishDate, "fintualPollDayCaughtUp").mockImplementation((pollYmd: string) => pollYmd === "2026-09-10");
    vi.spyOn(fintualCertV2Reconcile, "fintualCertV2PollReconciled").mockReturnValue(true);
    expect(fintualGlobalSyncSettledForChileDay("2026-09-10")).toBe(true);
    expect(fintualGlobalSyncSettledForChileDay("2026-09-11")).toBe(false);
  });
});

describe("holdingPriceAt on a day after today (the current month's month-end point)", () => {
  it("reads the newest stored cuota, never the proxy of a session that has not happened", () => {
    // 2026-12-01 00:17 Chile: the chart's 2026-12-31 point asked the proxy for 12-31 (its cuota
    // is «pending», being in the future) and the observado frame threw 31 days past the series.
    seedProxyMeta(null);
    stubLatestPublished("2026-11-30");
    const STORED_DAY = "2026-11-30";
    db.prepare(
      `INSERT INTO fund_unit_daily (series_key, day, unit_value, note) VALUES (?, ?, 1234.5, 'vitest:rn-future-day')`
    ).run(APV, STORED_DAY);
    try {
      const now = new Date("2026-12-01T03:17:00Z");
      const fund = { kind: "fund", seriesKey: APV, quote: "clp" } as const;
      const price = holdingPriceAt(fund, "2026-12-31", { now });
      expect(price).toMatchObject({ price: 1234.5, as_of: STORED_DAY });
      expect(price!.source).not.toBe("proxy");
    } finally {
      db.prepare(`DELETE FROM fund_unit_daily WHERE series_key = ? AND day = ?`).run(APV, STORED_DAY);
    }
  });
});
