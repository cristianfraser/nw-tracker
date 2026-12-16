import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ChileWallClock } from "./chileDate.js";
import { isCryptoEodStale, isStocksMarketStale } from "./globalSyncStale.js";
import {
  installCryptoTickerFixture,
  removeCryptoTickerFixture,
} from "./test/cryptoTickerFixture.js";
import {
  installSantiagoTickerFixture,
  removeSantiagoTickerFixture,
} from "./test/santiagoTickerFixture.js";

const wed004Chile: ChileWallClock = {
  ymd: "2099-06-03",
  year: 2099,
  month: 6,
  day: 3,
  hour: 0,
  minute: 4,
  monthKey: "2099-06",
};

const cl: ChileWallClock = {
  ymd: "2026-05-26",
  year: 2026,
  month: 5,
  day: 26,
  hour: 23,
  minute: 56,
  monthKey: "2026-05",
};

describe("split equity sync buckets", () => {
  beforeAll(() => installCryptoTickerFixture());
  afterAll(() => removeCryptoTickerFixture());

  it("crypto is not stale before 23:55 Chile even if UTC day lags", () => {
    const early: ChileWallClock = { ...cl, hour: 20, minute: 0 };
    expect(isCryptoEodStale(early, {}, { force: false })).toBe(false);
  });

  it("Wed 00:04 Chile stays stale until completed UTC due day is in DB", () => {
    const now = new Date("2099-06-03T04:04:00Z");
    expect(isCryptoEodStale(wed004Chile, {}, { now })).toBe(true);
  });
});

describe("stocks_santiago stale (Chile calendar)", () => {
  beforeAll(() => installSantiagoTickerFixture());
  afterAll(() => removeSantiagoTickerFixture());

  it("is not stale when every .SN ticker has the due session's bar (US Labor Day, Bolsa open)", () => {
    const laborDayEvening = new Date("2026-09-07T17:30:00-03:00");
    expect(isStocksMarketStale("santiago", { force: false, now: laborDayEvening })).toBe(false);
  });

  it("stays stale through the night until the last closed Chile session's bar lands", () => {
    // Thursday 2099-06-04 morning: due carries over to Wednesday 2099-06-03, beyond the fixture bar.
    const nextMorning = new Date("2099-06-04T09:00:00-04:00");
    expect(isStocksMarketStale("santiago", { force: false, now: nextMorning })).toBe(true);
  });

  it("force marks it stale", () => {
    expect(isStocksMarketStale("santiago", { force: true })).toBe(true);
  });
});
