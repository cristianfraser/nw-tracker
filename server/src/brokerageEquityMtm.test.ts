import { afterEach, describe, expect, it } from "vitest";
import { dateAtTimeZoneWallClock } from "./chileDate.js";
import { db } from "./db.js";
import { equityTodayClp } from "./test/todayClpMarks.js";
import { clearLiveMarketQuotesForTest } from "./liveMarketQuotesDb.js";
import { computeEquityMtmClp } from "./brokerageEquityMtm.js";
import { NYSE, marketDisplaySessionYmd } from "./marketSession.js";

afterEach(() => {
  clearLiveMarketQuotesForTest();
});

describe("equityTodayNativeValue", () => {
  it("uses nyseDisplaySessionYmd after close", () => {
    const acct = db.prepare(`SELECT id FROM accounts WHERE equity_ticker = 'SPY' LIMIT 1`).get() as { id: number };
    // A stored session some days back: the test person's ledger moves with today.
    const { session } = db.prepare(`SELECT trade_date AS session FROM equity_daily WHERE ticker = 'SPY' ORDER BY trade_date DESC LIMIT 1 OFFSET 10`).get() as { session: string };
    const afterClose = dateAtTimeZoneWallClock(session, 17, 0, "America/New_York");
    const displayYmd = marketDisplaySessionYmd(NYSE, afterClose);
    const fromDisplay = computeEquityMtmClp(acct.id, displayYmd);
    const sync = equityTodayClp(acct.id, afterClose);
    expect(fromDisplay).not.toBeNull();
    expect(sync?.as_of_date).toBe(displayYmd);
    expect(sync?.value_clp).toBe(fromDisplay);
  });
});
