import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db } from "./db.js";
import {
  isAfterMarketClose,
  isBeforeMarketOpen,
  isMarketSessionOpen,
  isMarketTradingDay,
  marketDisplaySessionYmd,
  marketEodDueMinutes,
  marketPhase,
  marketPriceDayYmd,
  marketSessionYmd,
  priorMarketSessionYmd,
} from "./marketSession.js";

describe("NYSE (stored sessions, closed from close + 5)", () => {
  it("before the open, open, and closed from close + grace", () => {
    expect(isBeforeMarketOpen("nyse", new Date("2026-05-19T08:00:00-04:00"))).toBe(true);
    expect(isMarketSessionOpen("nyse", new Date("2026-05-19T09:30:00-04:00"))).toBe(true);
    expect(isMarketSessionOpen("nyse", new Date("2026-05-19T16:04:00-04:00"))).toBe(true);
    expect(isAfterMarketClose("nyse", new Date("2026-05-19T16:05:00-04:00"))).toBe(true);
  });

  it("a holiday is a closed day: no before-open, no session", () => {
    const memorial = new Date("2026-05-25T08:00:00-04:00");
    expect(isBeforeMarketOpen("nyse", memorial)).toBe(false);
    expect(isMarketSessionOpen("nyse", new Date("2026-05-25T12:00:00-04:00"))).toBe(false);
    expect(marketPhase("nyse", memorial)).toBe("closed_day");
  });

  it("display session: the last one on a holiday, today after the close, the prior one before the open", () => {
    expect(marketDisplaySessionYmd("nyse", new Date("2026-05-25T18:00:00-04:00"))).toBe("2026-05-22");
    expect(marketDisplaySessionYmd("nyse", new Date("2026-05-18T17:00:00-04:00"))).toBe("2026-05-18");
    expect(marketDisplaySessionYmd("nyse", new Date("2026-05-19T08:00:00-04:00"))).toBe("2026-05-18");
    expect(marketDisplaySessionYmd("nyse", new Date("2026-11-27T08:00:00-05:00"))).toBe("2026-11-25");
    expect(priorMarketSessionYmd("nyse", "2026-11-25")).toBe("2026-11-24");
  });
});

describe("Santiago (Chile public holidays, labelled by the Chile day)", () => {
  it("trades a bank-only day (31 December) and closes from 17:06", () => {
    expect(isMarketTradingDay("santiago", "2026-12-31")).toBe(true);
    expect(isMarketSessionOpen("santiago", new Date("2026-12-16T17:05:00-03:00"))).toBe(true);
    expect(isAfterMarketClose("santiago", new Date("2026-12-16T17:06:00-03:00"))).toBe(true);
  });

  it("prices are labelled with the Chile calendar day even on a closed day", () => {
    expect(marketPriceDayYmd("santiago", new Date("2026-12-19T12:00:00-03:00"))).toBe("2026-12-19");
    expect(marketSessionYmd("santiago", new Date("2026-12-19T12:00:00-03:00"))).toBe("2026-12-18");
  });
});

describe("London (sessions on file 2015–2030, weekdays outside)", () => {
  it("reads the stored sessions, Boxing Day's substitute closed, BST-shifted UTC times", () => {
    expect(isMarketTradingDay("london", "2026-12-28")).toBe(false);
    expect(isMarketTradingDay("london", "2026-12-24")).toBe(true);
    expect(isMarketSessionOpen("london", new Date("2026-06-01T07:00:00Z"))).toBe(true);
    expect(isAfterMarketClose("london", new Date("2026-06-01T15:31:00Z"))).toBe(true);
  });

  it("a weekday outside the coverage is a session", () => {
    expect(isMarketTradingDay("london", "2031-12-25")).toBe(true);
  });
});

describe("a market with stored sessions and a lunch break", () => {
  beforeAll(() => {
    db.prepare(
      `INSERT INTO markets (id, time_zone, day_basis, session_source, open_local, close_local, close_grace_minutes, past_coverage, covered_from, covered_through)
       VALUES ('vitest_hk', 'Asia/Hong_Kong', 'session', 'sessions', '09:30', '16:00', 0, 'throw', '2026-12-01', '2026-12-31')`
    ).run();
    db.prepare(
      `INSERT INTO market_sessions (market, session_date, open_utc, close_utc, break_start_utc, break_end_utc)
       VALUES ('vitest_hk', '2026-12-23', '2026-12-23T01:30:00Z', '2026-12-23T08:00:00Z', '2026-12-23T04:00:00Z', '2026-12-23T05:00:00Z'),
              ('vitest_hk', '2026-12-24', '2026-12-24T01:30:00Z', '2026-12-24T04:00:00Z', NULL, NULL)`
    ).run();
  });
  afterAll(() => {
    db.prepare(`DELETE FROM market_sessions WHERE market = 'vitest_hk'`).run();
    db.prepare(`DELETE FROM markets WHERE id = 'vitest_hk'`).run();
  });

  it("the break is not open, a half day closes at its own time", () => {
    expect(marketPhase("vitest_hk", new Date("2026-12-23T03:59:00Z"))).toBe("open");
    expect(marketPhase("vitest_hk", new Date("2026-12-23T04:30:00Z"))).toBe("break");
    expect(marketPhase("vitest_hk", new Date("2026-12-23T05:00:00Z"))).toBe("open");
    expect(marketPhase("vitest_hk", new Date("2026-12-24T04:00:00Z"))).toBe("after_close");
  });

  it("a day with no row inside the coverage is closed; outside the coverage it throws", () => {
    expect(isMarketTradingDay("vitest_hk", "2026-12-25")).toBe(false);
    expect(() => isMarketTradingDay("vitest_hk", "2027-01-04")).toThrow(/outside/);
  });
});

describe("sessions from the exchange calendar (migration 443)", () => {
  it("the NYSE's early close: open until 13:05, then closed; the regular day still runs to 16:05", () => {
    expect(isMarketSessionOpen("nyse", new Date("2026-11-27T13:04:00-05:00"))).toBe(true);
    expect(isAfterMarketClose("nyse", new Date("2026-11-27T13:05:00-05:00"))).toBe(true);
    expect(isMarketSessionOpen("nyse", new Date("2026-11-30T15:00:00-05:00"))).toBe(true);
    expect(marketEodDueMinutes("nyse", "2026-11-27")).toBe(13 * 60 + 5);
  });

  it("London's half day closes at 12:30 and its bar is due at 12:40; its history reaches 2015", () => {
    expect(isAfterMarketClose("london", new Date("2026-12-24T12:31:00Z"))).toBe(true);
    expect(isMarketSessionOpen("london", new Date("2026-12-23T16:00:00Z"))).toBe(true);
    expect(marketEodDueMinutes("london", "2026-12-24")).toBe(12 * 60 + 40);
    expect(marketEodDueMinutes("london", "2026-12-23")).toBe(16 * 60 + 40);
    expect(isMarketTradingDay("london", "2016-12-27")).toBe(false);
    expect(isMarketTradingDay("london", "2016-12-28")).toBe(true);
  });

  it("outside its sessions on file the NYSE trades on weekdays at its usual hours, as before", () => {
    expect(isMarketTradingDay("nyse", "2099-01-07")).toBe(true);
  });
});
