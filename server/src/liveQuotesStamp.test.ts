import { beforeEach, describe, expect, it } from "vitest";
import { listSessionMarketIds } from "./marketSession.js";
import {
  liveQuoteMovesSince,
  liveQuotesStamp,
  noteLiveQuotesChanged,
  resetLiveQuotesStampForTest,
} from "./liveQuotesStamp.js";

const BOOT = "2026-11-04T13:00:00.000Z";

beforeEach(() => resetLiveQuotesStampForTest(BOOT));

describe("liveQuotesStamp", () => {
  it("publishes a change at once and never moves the stamp back", () => {
    expect(liveQuotesStamp()).toBeNull();
    noteLiveQuotesChanged("2026-11-04T13:30:20.000Z", { tickers: ["SPY"] });
    expect(liveQuotesStamp()).toBe("2026-11-04T13:30:20.000Z");
    // Dated before the stamp a client may already hold: logged just after it, so it is seen.
    noteLiveQuotesChanged("2026-11-04T13:30:10.000Z", { fx: ["USD_CLP"] });
    expect(liveQuotesStamp()).toBe("2026-11-04T13:30:20.001Z");
    expect(liveQuoteMovesSince("2026-11-04T13:30:20.000Z")?.fx).toEqual(["USD_CLP"]);
  });

  it("answers the union of what moved after a stamp the client saw", () => {
    noteLiveQuotesChanged("2026-11-04T13:30:00.000Z", { tickers: ["btc-usd"] });
    noteLiveQuotesChanged("2026-11-04T13:30:05.000Z", { tickers: ["SPY", "VEA"] });
    noteLiveQuotesChanged("2026-11-04T13:30:10.000Z", { fx: ["EUR_USD"] });
    noteLiveQuotesChanged("2026-11-04T13:30:12.000Z", { fx: ["USD_CLP"] });
    noteLiveQuotesChanged("2026-11-04T13:30:15.000Z", { tickers: ["SPY"], dimming: true });
    expect(liveQuoteMovesSince("2026-11-04T13:30:00.000Z")).toEqual({
      all: false,
      tickers: ["SPY", "VEA"],
      fx: ["USD_CLP", "EUR_USD"],
      dimming: true,
      data: false,
      mode: false,
      anchors: [],
    });
    expect(liveQuoteMovesSince("2026-11-04T13:30:15.000Z")).toBeNull();
  });

  it("reads a stamp from before this process, or none, as everything", () => {
    noteLiveQuotesChanged("2026-11-04T13:30:00.000Z", { tickers: ["SPY"] });
    expect(liveQuoteMovesSince("2026-11-04T12:59:00.000Z")?.all).toBe(true);
    expect(liveQuoteMovesSince(null)?.all).toBe(true);
  });

  it("reads a stamp the log no longer reaches as everything", () => {
    for (let i = 0; i < 501; i++) {
      noteLiveQuotesChanged(new Date(Date.parse("2026-11-04T14:00:00.000Z") + i * 1000).toISOString(), {
        tickers: ["SPY"],
      });
    }
    // The first entry (14:00:00) was dropped: a client that saw only it may have missed nothing,
    // but the log cannot tell.
    expect(liveQuoteMovesSince("2026-11-04T13:59:59.000Z")?.all).toBe(true);
    expect(liveQuoteMovesSince("2026-11-04T14:00:00.000Z")?.all).toBe(false);
  });

  it("carries the anchor moves of the markets that opened, and an `all` answer covers every market", () => {
    noteLiveQuotesChanged("2026-11-04T13:30:00.000Z", { anchors: ["nyse"] });
    noteLiveQuotesChanged("2026-11-04T13:31:00.000Z", { anchors: ["london", "nyse"] });
    expect(liveQuoteMovesSince(BOOT)?.anchors).toEqual(["london", "nyse"]);
    expect(liveQuoteMovesSince("2026-11-04T13:30:00.000Z")?.anchors).toEqual(["london", "nyse"]);
    expect(liveQuoteMovesSince("2026-11-04T12:00:00.000Z")?.all).toBe(true);
    expect(liveQuoteMovesSince("2026-11-04T12:00:00.000Z")?.anchors).toEqual(listSessionMarketIds());
  });

  it("passes on a data write beside the prices that moved", () => {
    noteLiveQuotesChanged("2026-11-04T13:30:00.000Z", { tickers: ["SPY"] });
    noteLiveQuotesChanged("2026-11-04T13:30:05.000Z", { data: true });
    expect(liveQuoteMovesSince(BOOT)).toEqual({ all: false, tickers: ["SPY"], fx: [], dimming: false, data: true, mode: false, anchors: [] });
    expect(liveQuoteMovesSince("2026-11-04T13:30:00.000Z")?.data).toBe(true);
    expect(liveQuotesStamp()).toBe("2026-11-04T13:30:05.000Z");
  });

  it("passes on an everything-moved entry", () => {
    noteLiveQuotesChanged("2026-11-04T13:30:00.000Z", { all: true });
    expect(liveQuoteMovesSince(BOOT)?.all).toBe(true);
  });
});
