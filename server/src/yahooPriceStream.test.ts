import { describe, expect, it } from "vitest";
import { offHoursStreamTick, streamTickInSession } from "./yahooPriceStream.js";
import type { YahooPricingTick } from "./yahooPricingData.js";

const tick = (symbol: string, at: string, marketHours: YahooPricingTick["marketHours"] = "regular"): YahooPricingTick => ({
  symbol,
  price: 100,
  timeMs: Date.parse(at),
  marketHours,
  marketHoursCode: { pre: 0, regular: 1, post: 2, extended: 3, overnight: 4, unknown: 9 }[marketHours],
  previousClose: null,
});

// 2026-06-01 is a Monday: NYSE open 13:30–20:00 UTC, Santiago 09:30–17:05 Chile (UTC−4).
const NYSE_OPEN = new Date("2026-06-01T16:00:00Z");
const SATURDAY = new Date("2026-06-06T16:00:00Z");

describe("streamTickInSession", () => {
  it("keeps a regular NYSE print of today's session while it is open", () => {
    expect(streamTickInSession(tick("SPY", "2026-06-01T15:59:58Z"), NYSE_OPEN)).toBe(true);
  });

  it("drops pre- and post-market prints", () => {
    expect(streamTickInSession(tick("SPY", "2026-06-01T15:59:58Z", "post"), NYSE_OPEN)).toBe(false);
    expect(streamTickInSession(tick("SPY", "2026-06-01T15:59:58Z", "pre"), NYSE_OPEN)).toBe(false);
  });

  it("drops a print from an earlier session (a subscribe snapshot)", () => {
    expect(streamTickInSession(tick("SPY", "2026-05-29T19:59:00Z"), NYSE_OPEN)).toBe(false);
  });

  it("drops NYSE prints while the market is closed, keeps crypto", () => {
    expect(streamTickInSession(tick("SPY", "2026-06-06T15:59:00Z"), SATURDAY)).toBe(false);
    expect(streamTickInSession(tick("BTC-USD", "2026-06-06T15:59:00Z"), SATURDAY)).toBe(true);
  });

  it("keeps a Santiago print only in the Chile session", () => {
    expect(streamTickInSession(tick("CFIETFIPSA.SN", "2026-06-01T15:00:00Z"), NYSE_OPEN)).toBe(true);
    expect(streamTickInSession(tick("CFIETFIPSA.SN", "2026-06-01T23:00:00Z"), new Date("2026-06-01T23:30:00Z"))).toBe(false);
  });

  it("keeps the dollar only while its fx day is open", () => {
    expect(streamTickInSession(tick("CLP=X", "2026-06-01T15:59:00Z"), NYSE_OPEN)).toBe(true);
    expect(streamTickInSession(tick("CLP=X", "2026-06-06T15:59:00Z"), SATURDAY)).toBe(false);
  });
});

// 2026-12-06 is a Sunday (EST, UTC−5): the overnight session into Monday opens at 20:00 New York.
const SUNDAY_NIGHT = new Date("2026-12-07T02:47:00Z"); // Sun 21:47 New York

describe("offHoursStreamTick", () => {
  it("keeps an overnight NYSE trade, dated the next trading day", () => {
    expect(offHoursStreamTick(tick("SPY", "2026-12-07T02:48:00Z", "overnight"), SUNDAY_NIGHT, true)).toEqual({
      session: "overnight",
      sessionYmd: "2026-12-07",
    });
  });

  it("keeps nothing with the setting off", () => {
    expect(offHoursStreamTick(tick("SPY", "2026-12-07T02:48:00Z", "overnight"), SUNDAY_NIGHT, false)).toBeNull();
  });

  it("drops a replayed regular print (AAPL replayed Friday's close as regular on Sunday night)", () => {
    const replay = tick("SPY", "2026-12-04T21:00:01Z", "regular");
    expect(streamTickInSession(replay, SUNDAY_NIGHT)).toBe(false);
    expect(offHoursStreamTick(replay, SUNDAY_NIGHT, true)).toBeNull();
  });

  it("drops a tick whose code does not name the session its time falls in", () => {
    // 17:00 New York is post-market: an absent field 7 reads as pre.
    const at = new Date("2026-12-07T22:05:00Z");
    expect(offHoursStreamTick(tick("SPY", "2026-12-07T22:00:00Z", "pre"), at, true)).toBeNull();
    expect(offHoursStreamTick(tick("SPY", "2026-12-07T22:00:00Z", "post"), at, true)).toEqual({
      session: "post",
      sessionYmd: "2026-12-07",
    });
  });

  it("drops overnight ticks on Friday night, crypto and the dollar", () => {
    const fridayNight = new Date("2026-12-12T03:00:00Z"); // Fri 22:00 New York
    expect(offHoursStreamTick(tick("SPY", "2026-12-12T02:59:00Z", "overnight"), fridayNight, true)).toBeNull();
    expect(offHoursStreamTick(tick("BTC-USD", "2026-12-07T02:48:00Z", "overnight"), SUNDAY_NIGHT, true)).toBeNull();
    expect(offHoursStreamTick(tick("CLP=X", "2026-12-07T02:48:00Z", "overnight"), SUNDAY_NIGHT, true)).toBeNull();
  });

  it("drops an index registered on the New York calendar", () => {
    expect(offHoursStreamTick(tick("DX-Y.NYB", "2026-12-07T02:48:00Z", "overnight"), SUNDAY_NIGHT, true)).toBeNull();
  });

  it("drops a tick stamped in the future", () => {
    expect(offHoursStreamTick(tick("SPY", "2026-12-07T02:55:00Z", "overnight"), SUNDAY_NIGHT, true)).toBeNull();
  });
});
