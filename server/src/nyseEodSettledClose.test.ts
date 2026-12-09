/**
 * The NYSE close stored in `equity_daily` is settled only once Yahoo's own daily bar carries it.
 * Replays 2026-12-07 with a synthetic ticker: right after the bell the bar's close is null and the
 * chart meta shows a print from before the closing auction (721.19); from ~16:35 New York the meta
 * shows the official close (721.14); the bar filled overnight.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { db } from "./db.js";
import {
  equityNyseEodSettledSessionYmd,
  syncEquityEodFromYahoo,
  type EquityEodSyncResult,
} from "./equityEodSync.js";
import {
  isStocksNyseStale,
  staleDimmingSources,
  stocksNysePublisherLag,
  type SyncSourceStatusRow,
} from "./globalSyncStale.js";
import type { ChileWallClock } from "./chileDate.js";
import { declareTestInstrument } from "./test/instrumentFixtures.js";
import { listWatchlistNyseTickersForEodSync } from "./watchlist.js";

const TICKER = "VTEODSETTLE";
const sec = (iso: string) => Math.floor(new Date(iso).getTime() / 1000);
const FRI_BAR = sec("2026-12-04T09:30:00-05:00");
const MON_BAR = sec("2026-12-07T09:30:00-05:00");
const TUE_BAR = sec("2026-12-08T09:30:00-05:00");
const MON_CLOSE = sec("2026-12-07T16:00:00-05:00");

type Chart = { timestamp: number[]; closes: (number | null)[]; metaPrice: number; metaTime: number };

function serveChart(chart: Chart): void {
  vi.stubGlobal("fetch", (async (u: unknown) => {
    const url = String(u);
    if (!url.includes(`/chart/${TICKER}?`)) throw new Error(`unexpected fetch ${url}`);
    const body = {
      chart: {
        result: [
          {
            meta: { regularMarketPrice: chart.metaPrice, regularMarketTime: chart.metaTime, instrumentType: "ETF", currency: "USD" },
            timestamp: chart.timestamp,
            indicators: { quote: [{ close: chart.closes }] },
          },
        ],
      },
    };
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch);
}

function storedClose(ymd: string): number | null {
  const row = db.prepare(`SELECT close FROM equity_daily WHERE ticker = ? AND trade_date = ?`).get(TICKER, ymd) as
    | { close: number }
    | undefined;
  return row?.close ?? null;
}

async function syncAt(iso: string): Promise<EquityEodSyncResult> {
  const [r] = await syncEquityEodFromYahoo([TICKER], { now: new Date(iso) });
  return r!;
}

beforeAll(() => {
  declareTestInstrument(TICKER);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

afterAll(() => {
  db.prepare(`DELETE FROM equity_daily WHERE ticker = ?`).run(TICKER);
  db.prepare(`DELETE FROM equity_dividends WHERE ticker = ?`).run(TICKER);
  db.prepare(`DELETE FROM market_symbols WHERE ticker = ?`).run(TICKER);
});

describe("stocks_nyse stores the settled close", () => {
  it("stands in the meta price while the bar has no close, follows its revision, and settles on the bar", async () => {
    // 16:10 New York: the bar's close is null, the meta shows the pre-auction print.
    serveChart({ timestamp: [FRI_BAR, MON_BAR], closes: [728.08, null], metaPrice: 721.19, metaTime: MON_CLOSE });
    const early = await syncAt("2026-12-07T16:10:00-05:00");
    expect(early).toMatchObject({ dueSessionYmd: "2026-12-07", usedMetaClose: true, dueSessionSettled: false, stillMissingDueSession: false });
    expect(storedClose("2026-12-07")).toBe(721.19);

    // 16:40: still no bar close; the meta now holds the official close, which replaces the row.
    serveChart({ timestamp: [FRI_BAR, MON_BAR], closes: [728.08, null], metaPrice: 721.14, metaTime: MON_CLOSE });
    const revised = await syncAt("2026-12-07T16:40:00-05:00");
    expect(revised.dueSessionSettled).toBe(false);
    expect(storedClose("2026-12-07")).toBe(721.14);

    // After midnight New York the evening's session is still the one asked about (carry-over).
    serveChart({ timestamp: [FRI_BAR, MON_BAR], closes: [728.08, null], metaPrice: 721.14, metaTime: MON_CLOSE });
    const overnight = await syncAt("2026-12-08T01:00:00-05:00");
    expect(overnight).toMatchObject({ dueSessionYmd: "2026-12-07", dueSessionSettled: false });

    // 06:53 Tuesday: the bar carries its own close — settled.
    serveChart({ timestamp: [FRI_BAR, MON_BAR], closes: [728.08, 721.14], metaPrice: 721.14, metaTime: MON_CLOSE });
    const settled = await syncAt("2026-12-08T06:53:00-05:00");
    expect(settled).toMatchObject({ dueSessionYmd: "2026-12-07", usedMetaClose: false, dueSessionSettled: true });
    expect(storedClose("2026-12-07")).toBe(721.14);
  });

  it("never stores the next session's in-progress bar on a carry-over run", async () => {
    serveChart({
      timestamp: [FRI_BAR, MON_BAR, TUE_BAR],
      closes: [728.08, 721.14, 724.5],
      metaPrice: 724.5,
      metaTime: sec("2026-12-08T12:00:00-05:00"),
    });
    const r = await syncAt("2026-12-08T12:00:00-05:00");
    expect(r).toMatchObject({ dueSessionYmd: "2026-12-07", dueSessionSettled: true });
    expect(storedClose("2026-12-08")).toBeNull();
  });
});

describe("the settled marker and the stale rule", () => {
  const result = (ticker: string, settled: boolean): EquityEodSyncResult => ({
    ticker,
    rows: 1,
    dueSessionYmd: "2026-12-07",
    dueSessionSettled: settled,
    stillMissingDueSession: false,
  });
  const at = new Date("2026-12-07T20:00:00-05:00");

  it("names the session only when every NYSE ticker read the bar's own close", () => {
    const tickers = listWatchlistNyseTickersForEodSync();
    expect(tickers.length).toBeGreaterThan(0);
    expect(equityNyseEodSettledSessionYmd(tickers.map((t) => result(t, true)), at)).toBe("2026-12-07");
    expect(equityNyseEodSettledSessionYmd(tickers.map((t, i) => result(t, i !== 0)), at)).toBeNull();
    expect(equityNyseEodSettledSessionYmd(tickers.slice(1).map((t) => result(t, true)), at)).toBeNull();
  });

  it("keeps the source stale until the last closed session is settled, carrying over into the next day", () => {
    const tuesdayNoon = new Date("2026-12-08T12:00:00-05:00");
    expect(isStocksNyseStale({ equityEodNySettledSessionYmd: "2026-12-04" }, { now: tuesdayNoon })).toBe(true);
    expect(isStocksNyseStale({ equityEodNySettledSessionYmd: "2026-12-07" }, { now: tuesdayNoon })).toBe(false);
    expect(isStocksNyseStale({}, { now: tuesdayNoon })).toBe(true);
  });

  it("does not dim the NYSE accounts while Yahoo's bar settles the close", () => {
    const cl: ChileWallClock = { ymd: "2026-12-08", year: 2026, month: 12, day: 8, hour: 3, minute: 0, monthKey: "2026-12" };
    const row: SyncSourceStatusRow = {
      source: "stocks_nyse",
      status: "stale",
      stale: true,
      publisher_lag: { expected_ymd: "2026-12-07", published_ymd: "2026-12-04", last_checked_at: "2026-12-08T05:45:00Z" },
      next_sync: null,
      next_sync_imminent: true,
      today_day_kind: "open",
    };
    expect(staleDimmingSources([row], cl)).toEqual([]);
    // No session settled yet (the first night): the close is on file, so it does not dim either.
    const firstNight = { ...row, publisher_lag: { ...row.publisher_lag!, published_ymd: null } };
    expect(staleDimmingSources([firstNight], cl)).toEqual([]);
    expect(staleDimmingSources([{ ...row, publisher_lag: null }], cl)).toEqual(["stocks_nyse"]);
  });

  it("reads Yahoo's lag on the first night, before any session was settled, once the closes are on file", () => {
    // 23:00 New York Monday: the evening's closes are stored (meta prices), the bar has none yet.
    const now = new Date("2026-12-07T23:00:00-05:00");
    const checked = new Date(now.getTime() - 5 * 60 * 1000).toISOString();
    const added: string[] = [];
    const insert = db.prepare(
      `INSERT INTO equity_daily (ticker, trade_date, close, currency) VALUES (?, '2026-12-07', 100, 'usd')
       ON CONFLICT DO NOTHING`
    );
    try {
      for (const t of listWatchlistNyseTickersForEodSync()) if (insert.run(t).changes > 0) added.push(t);
      expect(stocksNysePublisherLag({ equityEodNyLastCheckedAt: checked }, now.getTime())).toEqual({
        expected_ymd: "2026-12-07",
        published_ymd: null,
        last_checked_at: checked,
      });
    } finally {
      const del = db.prepare(`DELETE FROM equity_daily WHERE ticker = ? AND trade_date = '2026-12-07'`);
      for (const t of added) del.run(t);
    }
  });
});
