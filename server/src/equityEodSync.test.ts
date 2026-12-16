import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ChileWallClock } from "./chileDate.js";
import {
  installCryptoTickerFixture,
  removeCryptoTickerFixture,
} from "./test/cryptoTickerFixture.js";
import {
  CRYPTO_EOD_SYNC_AFTER_MINUTE_CHILE,
  capCryptoEodSeriesToCompletedUtcDay,
  capEodSeriesToMaxTradeDate,
  cryptoCompletedUtcYmd,
  cryptoEodChangeLogDates,
  cryptoEodDueUtcYmd,
  describeEquityNyseEodSyncNote,
  equityEodNyseDueSessionYmd,
  equityEodNyseSyncDue,
  equityEodMarketSyncDue,
  isCryptoEodSyncWindow,
  isMarketEodSyncWindow,
  utcYmdAtChileWallClock,
} from "./equityEodSync.js";

function cl(ymd: string, hour: number, minute = 0): ChileWallClock {
  const [ys, ms, ds] = ymd.split("-");
  const year = Number(ys);
  const month = Number(ms);
  const day = Number(ds);
  return { ymd, year, month, day, hour, minute, monthKey: ymd.slice(0, 7) };
}

describe("equityEodNyseSyncDue", () => {
  it("is null on US holidays (Memorial Day — crypto may sync, NYSE bar not due)", () => {
    const memorialEveningNy = new Date("2026-05-25T22:00:00-04:00");
    expect(equityEodNyseSyncDue(memorialEveningNy)).toBeNull();
  });

  it("is the NY session after 16:05 ET on trading days", () => {
    const tueEveningNy = new Date("2026-05-26T22:00:00-04:00");
    expect(equityEodNyseSyncDue(tueEveningNy)).toBe("2026-05-26");
  });

  it("is null before 16:05 ET on trading days", () => {
    const tueMorningNy = new Date("2026-05-26T10:00:00-04:00");
    expect(equityEodNyseSyncDue(tueMorningNy)).toBeNull();
  });
});

describe("equityEodNyseDueSessionYmd", () => {
  it("is today's session from 16:05 New York", () => {
    expect(equityEodNyseDueSessionYmd(new Date("2026-12-07T16:05:00-05:00"))).toBe("2026-12-07");
  });

  it("carries over the evening's session past midnight New York and through the next session", () => {
    expect(equityEodNyseDueSessionYmd(new Date("2026-12-08T00:30:00-05:00"))).toBe("2026-12-07");
    expect(equityEodNyseDueSessionYmd(new Date("2026-12-08T12:00:00-05:00"))).toBe("2026-12-07");
  });

  it("is the last session on a weekend and a US holiday", () => {
    expect(equityEodNyseDueSessionYmd(new Date("2026-12-06T12:00:00-05:00"))).toBe("2026-12-04");
    expect(equityEodNyseDueSessionYmd(new Date("2026-05-25T22:00:00-04:00"))).toBe("2026-05-22");
  });
});

describe("equityEodMarketSyncDue on Santiago (Chile calendar, never the NYSE one)", () => {
  it("is today from 17:10 Chile on a Chile business day that is a US holiday (Labor Day 2026)", () => {
    expect(equityEodMarketSyncDue("santiago", new Date("2026-09-07T17:30:00-03:00"))).toBe("2026-09-07");
  });

  it("carries over the last closed Chile session before 17:10", () => {
    expect(equityEodMarketSyncDue("santiago", new Date("2026-09-07T16:00:00-03:00"))).toBe("2026-09-04");
    expect(equityEodMarketSyncDue("santiago", new Date("2026-09-08T09:00:00-03:00"))).toBe("2026-09-07");
  });

  it("skips Chilean holidays and the weekend (Fiestas Patrias)", () => {
    expect(equityEodMarketSyncDue("santiago", new Date("2026-09-18T20:00:00-03:00"))).toBe("2026-09-17");
    expect(equityEodMarketSyncDue("santiago", new Date("2026-09-20T12:00:00-03:00"))).toBe("2026-09-17");
  });

  it("is due on Memorial Day too (NYSE closed, Bolsa open)", () => {
    expect(equityEodMarketSyncDue("santiago", new Date("2026-05-25T18:00:00-04:00"))).toBe("2026-05-25");
  });
});

describe("isMarketEodSyncWindow on Santiago", () => {
  it("opens at 17:10 Chile", () => {
    expect(isMarketEodSyncWindow("santiago", cl("2026-09-07", 17, 9))).toBe(false);
    expect(isMarketEodSyncWindow("santiago", cl("2026-09-07", 17, 10))).toBe(true);
    expect(isMarketEodSyncWindow("santiago", cl("2026-09-07", 23, 59))).toBe(true);
  });
});

describe("capEodSeriesToMaxTradeDate", () => {
  it("drops bars after the due session (Yahoo's in-progress daily bar)", () => {
    const series = { dates: ["2026-09-04", "2026-09-07", "2026-09-08"], closes: [1383, 1387.4, 1390] };
    expect(capEodSeriesToMaxTradeDate(series, "2026-09-07")).toEqual({
      dates: ["2026-09-04", "2026-09-07"],
      closes: [1383, 1387.4],
    });
  });
});

describe("isCryptoEodSyncWindow", () => {
  it("opens at 23:55 Chile", () => {
    expect(isCryptoEodSyncWindow(cl("2026-05-26", 23, 54))).toBe(false);
    expect(isCryptoEodSyncWindow(cl("2026-05-26", 23, 55))).toBe(true);
    expect(isCryptoEodSyncWindow(cl("2026-05-26", 23, CRYPTO_EOD_SYNC_AFTER_MINUTE_CHILE))).toBe(
      true
    );
    expect(isCryptoEodSyncWindow(cl("2026-05-27", 0, 0))).toBe(false);
  });
});

describe("cryptoCompletedUtcYmd", () => {
  it("is yesterday UTC relative to now", () => {
    expect(cryptoCompletedUtcYmd(new Date("2026-06-12T04:01:00Z"))).toBe("2026-06-11");
  });
});

describe("cryptoEodChangeLogDates", () => {
  it("maps due UTC day to that bar and its predecessor", () => {
    expect(cryptoEodChangeLogDates("2026-05-27")).toEqual({
      oldDate: "2026-05-26",
      newDate: "2026-05-27",
    });
  });
});

describe("capCryptoEodSeriesToCompletedUtcDay", () => {
  it("drops in-progress UTC day bars", () => {
    const now = new Date("2026-06-12T04:01:00Z");
    const capped = capCryptoEodSeriesToCompletedUtcDay(
      {
        dates: ["2026-06-10", "2026-06-11", "2026-06-12"],
        closes: [100, 110, 120],
      },
      now
    );
    expect(capped).toEqual({
      dates: ["2026-06-10", "2026-06-11"],
      closes: [100, 110],
    });
  });
});

describe("cryptoEodDueUtcYmd", () => {
  beforeAll(() => installCryptoTickerFixture());
  afterAll(() => removeCryptoTickerFixture());

  it("at Tue 23:55 Chile due is last completed UTC day (Tuesday)", () => {
    const at2355Utc = utcYmdAtChileWallClock("2026-05-26", 23, 55);
    expect(at2355Utc).toBe("2026-05-27");
    expect(cryptoEodDueUtcYmd(cl("2026-05-26", 23, 55), new Date("2026-05-27T03:55:00Z"))).toBe(
      "2026-05-26"
    );
  });

  it("Wed 00:04 Chile carryover still due Tuesday completed UTC day when missing from DB", () => {
    const now = new Date("2099-06-03T04:04:00Z");
    expect(cryptoEodDueUtcYmd(cl("2099-06-03", 0, 4), now)).toBe("2099-06-02");
  });

  it("12 Jun 00:01 Chile due is 11 Jun UTC, not in-progress 12 Jun", () => {
    // 2099 like the carryover test above: the due check consults equity_daily, so a
    // past fixture date starts passing/failing based on what the copied dev DB contains.
    const now = new Date("2099-06-12T04:01:00Z");
    expect(cryptoEodDueUtcYmd(cl("2099-06-12", 0, 1), now)).toBe("2099-06-11");
  });

  it("Tue 20:00 Chile is not due when prior window UTC is caught up", () => {
    expect(cryptoEodDueUtcYmd(cl("2026-05-26", 20, 0))).toBeNull();
  });
});

describe("describeEquityNyseEodSyncNote", () => {
  it("describes still-missing due session", () => {
    expect(
      describeEquityNyseEodSyncNote({
        ticker: "SPY",
        rows: 16,
        dueSessionYmd: "2026-06-17",
        yahooLatestDate: "2026-06-16",
        dbLatestDate: "2026-06-16",
        stillMissingDueSession: true,
      })
    ).toBe("SPY: still missing 2026-06-17 (Yahoo 2026-06-16, DB 2026-06-16)");
  });

  it("describes meta close fallback", () => {
    expect(
      describeEquityNyseEodSyncNote({
        ticker: "VEA",
        rows: 16,
        dueSessionYmd: "2026-06-17",
        usedMetaClose: true,
      })
    ).toBe("VEA: 2026-06-17 close not settled yet (Yahoo's daily bar has no close; stored the chart meta price)");
  });
});
