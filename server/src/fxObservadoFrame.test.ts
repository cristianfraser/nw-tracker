import { afterEach, describe, expect, it } from "vitest";
import { cacheDepNodeReadsLiveInput, newCacheDepNode, runInCacheDepNode } from "./cacheDependencies.js";
import { dateAtTimeZoneWallClock } from "./chileDate.js";
import { db } from "./db.js";
import { LIVE_FX_SYMBOL } from "./liveMarketQuotesConfig.js";
import { interbankWindowAverageClpPerUsd, observadoFrameFxForDay } from "./fxObservadoFrame.js";
import { pruneLiveMarketQuotes } from "./liveMarketQuotesDb.js";

// Far-future synthetic dates: nothing real is published there, so the series head and the
// "first row after" lookups are exactly the rows this file seeds. Every row is removed in
// afterEach, including the live prints (a 2091 fetched_at would otherwise be "the latest print").
const D_PUB_A = "2091-03-05"; // publication of 03-04's trades
const D_PUB_B = "2091-03-06"; // publication of 03-05's trades
const D_PUB_C = "2091-03-14"; // publication after an 8-day hole
const CHILE_TZ = "America/Santiago";

function seedObservado(rows: Record<string, number>): void {
  for (const [date, value] of Object.entries(rows)) {
    db.prepare(`INSERT INTO fx_daily_bcentral (date, clp_per_usd) VALUES (?, ?)`).run(date, value);
  }
}

function seedPrint(ymd: string, hour: number, minute: number, value: number): void {
  const fetchedAt = dateAtTimeZoneWallClock(ymd, hour, minute, CHILE_TZ).toISOString();
  db.prepare(
    `INSERT INTO live_market_quotes (symbol, kind, value, currency, session_ymd, previous_value, fetched_at)
     VALUES (?, 'fx', ?, NULL, ?, NULL, ?)`
  ).run(LIVE_FX_SYMBOL, value, ymd, fetchedAt);
}

function chileInstant(ymd: string, hour: number, minute: number): Date {
  return dateAtTimeZoneWallClock(ymd, hour, minute, CHILE_TZ);
}

afterEach(() => {
  db.prepare(`DELETE FROM fx_daily_bcentral WHERE date >= '2091-01-01' AND date < '2092-01-01'`).run();
  db.prepare(
    `DELETE FROM live_market_quotes WHERE kind = 'fx' AND session_ymd >= '2091-01-01' AND session_ymd < '2092-01-01'`
  ).run();
});

describe("observadoFrameFxForDay — published", () => {
  it("day D reads the first observado published after D (day D's interbank average)", () => {
    seedObservado({ [D_PUB_A]: 900, [D_PUB_B]: 910, [D_PUB_C]: 920 });
    expect(observadoFrameFxForDay("2091-03-04")).toEqual({ clp_per_usd: 900, source: "published", as_of: D_PUB_A });
    expect(observadoFrameFxForDay("2091-03-05")).toEqual({ clp_per_usd: 910, source: "published", as_of: D_PUB_B });
    // A weekend/holiday day reads the next publication too (the last business day's trades).
    expect(observadoFrameFxForDay("2091-03-13")).toEqual({ clp_per_usd: 920, source: "published", as_of: D_PUB_C });
  });

  it("a publication more than 7 days after D is a series gap, never the frame", () => {
    seedObservado({ [D_PUB_A]: 900, [D_PUB_B]: 910, [D_PUB_C]: 920 });
    // 03-06 → next row 03-14 is 8 days later.
    expect(() => observadoFrameFxForDay("2091-03-06")).toThrow(/fx_daily_bcentral gap/);
    // 03-07 → 03-14 is exactly 7 days: allowed (a long weekend plus holidays).
    expect(observadoFrameFxForDay("2091-03-07").as_of).toBe(D_PUB_C);
  });
});

describe("observadoFrameFxForDay — pending publication", () => {
  it("carries the last published observado when no prints exist", () => {
    seedObservado({ [D_PUB_A]: 900, [D_PUB_B]: 910, [D_PUB_C]: 920 });
    expect(observadoFrameFxForDay(D_PUB_C, chileInstant(D_PUB_C, 16, 0))).toEqual({
      clp_per_usd: 920,
      source: "carry",
      as_of: D_PUB_C,
    });
    expect(observadoFrameFxForDay("2091-03-20", chileInstant("2091-03-20", 16, 0)).source).toBe("carry");
  });

  it("refuses to carry a series whose head is more than 7 days old", () => {
    seedObservado({ [D_PUB_A]: 900, [D_PUB_B]: 910, [D_PUB_C]: 920 });
    expect(() => observadoFrameFxForDay("2091-03-22", chileInstant("2091-03-22", 16, 0))).toThrow(
      /the dólar observado sync is stale \(sbif_usd, or sii_observado/
    );
  });

  it("averages the live CLP=X prints inside the 09:00–14:00 Chile interbank window", () => {
    seedObservado({ [D_PUB_A]: 900, [D_PUB_B]: 910, [D_PUB_C]: 920 });
    seedPrint(D_PUB_C, 8, 30, 800); // before the window — ignored
    seedPrint(D_PUB_C, 9, 30, 950);
    seedPrint(D_PUB_C, 10, 0, 960);
    seedPrint(D_PUB_C, 10, 30, 970);
    seedPrint(D_PUB_C, 13, 30, 980);
    seedPrint(D_PUB_C, 14, 30, 1000); // after the market closed — ignored

    const afterClose = observadoFrameFxForDay(D_PUB_C, chileInstant(D_PUB_C, 16, 0));
    expect(afterClose).toEqual({ clp_per_usd: 965, source: "interbank_window", as_of: D_PUB_C });

    // Running average while the window is open: only prints up to `now` count.
    expect(interbankWindowAverageClpPerUsd(D_PUB_C, chileInstant(D_PUB_C, 10, 45))).toEqual({
      clp_per_usd: 960,
      prints: 3,
    });
    expect(observadoFrameFxForDay(D_PUB_C, chileInstant(D_PUB_C, 10, 45)).clp_per_usd).toBe(960);
  });

  it("needs at least three prints before a window average counts, else carries", () => {
    seedObservado({ [D_PUB_A]: 900, [D_PUB_B]: 910, [D_PUB_C]: 920 });
    seedPrint(D_PUB_C, 9, 30, 950);
    seedPrint(D_PUB_C, 10, 0, 960);
    expect(interbankWindowAverageClpPerUsd(D_PUB_C, chileInstant(D_PUB_C, 10, 15))).toBeNull();
    expect(observadoFrameFxForDay(D_PUB_C, chileInstant(D_PUB_C, 10, 15))).toEqual({
      clp_per_usd: 920,
      source: "carry",
      as_of: D_PUB_C,
    });
  });

  it("a window is a live input until it closes; a closed window's average is evidence on file", () => {
    seedObservado({ [D_PUB_A]: 900, [D_PUB_B]: 910, [D_PUB_C]: 920 });
    seedPrint(D_PUB_C, 9, 30, 950);
    seedPrint(D_PUB_C, 10, 0, 960);
    seedPrint(D_PUB_C, 10, 30, 970);
    const readsLive = (now: Date): boolean => {
      const node = newCacheDepNode();
      runInCacheDepNode(node, () => observadoFrameFxForDay(D_PUB_C, now));
      return cacheDepNodeReadsLiveInput(node);
    };
    // Before the window opens and while it is open a print can still enter it.
    expect(readsLive(chileInstant(D_PUB_C, 8, 0))).toBe(true);
    expect(readsLive(chileInstant(D_PUB_C, 10, 45))).toBe(true);
    // Once it closed — that afternoon, or days later while the observado is still pending (a
    // Friday read on Sunday) — nothing a tick writes can move it: a past figure may keep it.
    expect(readsLive(chileInstant(D_PUB_C, 14, 0))).toBe(false);
    expect(readsLive(chileInstant("2091-03-16", 0, 30))).toBe(false);
    expect(observadoFrameFxForDay(D_PUB_C, chileInstant("2091-03-16", 0, 30))).toEqual({
      clp_per_usd: 960,
      source: "interbank_window",
      as_of: D_PUB_C,
    });
  });

  it("before today's window opens, carries yesterday's window estimate while yesterday's publication is pending", () => {
    seedObservado({ [D_PUB_A]: 900, [D_PUB_B]: 910, [D_PUB_C]: 920 });
    seedPrint(D_PUB_C, 9, 30, 950);
    seedPrint(D_PUB_C, 10, 0, 960);
    seedPrint(D_PUB_C, 10, 30, 970);
    seedPrint(D_PUB_C, 13, 30, 980);
    // 03-15 08:00 Chile: no prints yet today, 03-14's observado (published 03-15) not synced —
    // the frame's last observation is 03-14's window average, not the row published on 03-14
    // (03-13's trades), which would pair today's basket with an interbank fx two days old.
    expect(observadoFrameFxForDay("2091-03-15", chileInstant("2091-03-15", 8, 0))).toEqual({
      clp_per_usd: 965,
      source: "carry",
      as_of: D_PUB_C,
    });
    // Once 03-15's own window has prints, they win.
    seedPrint("2091-03-15", 9, 10, 990);
    seedPrint("2091-03-15", 9, 20, 992);
    seedPrint("2091-03-15", 9, 30, 994);
    expect(observadoFrameFxForDay("2091-03-15", chileInstant("2091-03-15", 9, 35))).toEqual({
      clp_per_usd: 992,
      source: "interbank_window",
      as_of: "2091-03-15",
    });
  });

  it("a published row always outranks prints for the same day", () => {
    seedObservado({ [D_PUB_A]: 900, [D_PUB_B]: 910, [D_PUB_C]: 920 });
    seedPrint("2091-03-05", 10, 0, 1);
    seedPrint("2091-03-05", 10, 30, 1);
    seedPrint("2091-03-05", 11, 0, 1);
    expect(observadoFrameFxForDay("2091-03-05", chileInstant("2091-03-05", 16, 0)).clp_per_usd).toBe(910);
  });
});

describe("live-quotes prune — a pending day's window prints", () => {
  // 2026-12-09: the anchor day's observado was published only after a holiday, and the 48 h
  // prune took that day's window prints one tick at a time, moving the frame with nothing
  // announced. Here 03-06 is pending (nothing published after it) and its prints are 49–55 h old.
  const now = chileInstant("2091-03-08", 16, 0);
  const printValues = () =>
    (
      db
        .prepare(`SELECT value FROM live_market_quotes WHERE symbol = ? AND kind = 'fx' AND session_ymd >= '2091-01-01' ORDER BY fetched_at`)
        .all(LIVE_FX_SYMBOL) as { value: number }[]
    ).map((r) => r.value);

  it("keeps the window prints of a day whose observado is pending, so its frame does not move", () => {
    seedObservado({ [D_PUB_A]: 900, [D_PUB_B]: 910 }); // the newest publication is 03-06's
    seedPrint("2091-03-05", 10, 0, 1); // 03-05 is published (row 03-06): its prints may go
    seedPrint("2091-03-06", 8, 30, 2); // before the window
    seedPrint("2091-03-06", 9, 30, 950);
    seedPrint("2091-03-06", 11, 0, 960);
    seedPrint("2091-03-06", 13, 30, 970);
    seedPrint("2091-03-06", 15, 0, 3); // after the window
    const before = observadoFrameFxForDay("2091-03-06", now);
    expect(before).toEqual({ clp_per_usd: 960, source: "interbank_window", as_of: "2091-03-06" });

    pruneLiveMarketQuotes(48, now);

    expect(printValues()).toEqual([950, 960, 970]);
    expect(observadoFrameFxForDay("2091-03-06", now)).toEqual(before);
  });

  it("lets them go once the day's observado is published", () => {
    seedObservado({ [D_PUB_A]: 900, [D_PUB_B]: 910, "2091-03-07": 918 });
    seedPrint("2091-03-06", 9, 30, 950);
    seedPrint("2091-03-06", 11, 0, 960);
    seedPrint("2091-03-06", 13, 30, 970);

    pruneLiveMarketQuotes(48, now);

    expect(printValues()).toEqual([]);
    expect(observadoFrameFxForDay("2091-03-06", now)).toEqual({ clp_per_usd: 918, source: "published", as_of: "2091-03-07" });
  });
});
