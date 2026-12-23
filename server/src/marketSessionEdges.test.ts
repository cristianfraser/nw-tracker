import { afterEach, describe, expect, it, vi } from "vitest";
import { clearAggregationCache, getAggregationCached, aggregationCacheHasForTest } from "./cacheRegistry.js";
import { noteDayAnchorRead } from "./cacheDependencies.js";
import { liveQuoteMovesSince, resetLiveQuotesStampForTest } from "./liveQuotesStamp.js";
import {
  nextMarketOpenMs,
  nextSessionEdge,
  runDueSessionEdges,
  runSessionEdge,
  sessionEdgesBetween,
  setSessionEdgesHandledUntilForTest,
  type SessionEdge,
  setSessionEdgeListener,
} from "./marketSessionEdges.js";

const iso = (ms: number) => new Date(ms).toISOString();
const ms = (s: string) => Date.parse(s);

afterEach(() => {
  setSessionEdgeListener(null);
  clearAggregationCache();
});

describe("the next session edge across the three markets", () => {
  it("steps through Friday's edges in time order (December: Chile UTC−3, London UTC, New York UTC−5)", () => {
    // 2026-12-04, a Friday.
    const seq: [string, string, string, string][] = [
      ["2026-12-04T07:00:00Z", "2026-12-04T08:00:00.000Z", "london", "open"],
      ["2026-12-04T08:00:00Z", "2026-12-04T12:30:00.000Z", "santiago", "open"],
      ["2026-12-04T12:30:00Z", "2026-12-04T14:30:00.000Z", "nyse", "open"],
      ["2026-12-04T14:30:00Z", "2026-12-04T16:31:00.000Z", "london", "close"],
      ["2026-12-04T16:31:00Z", "2026-12-04T20:06:00.000Z", "santiago", "close"],
      ["2026-12-04T20:06:00Z", "2026-12-04T21:05:00.000Z", "nyse", "close"],
      ["2026-12-04T21:05:00Z", "2026-12-05T00:00:00.000Z", "london", "day_end"],
      ["2026-12-05T00:00:00Z", "2026-12-05T03:00:00.000Z", "santiago", "day_end"],
      ["2026-12-05T03:00:00Z", "2026-12-05T05:00:00.000Z", "nyse", "day_end"],
      ["2026-12-05T05:00:00Z", "2026-12-07T08:00:00.000Z", "london", "open"],
    ];
    for (const [now, at, market, kind] of seq) {
      const edge = nextSessionEdge(ms(now));
      expect([iso(edge.atMs), edge.market, edge.kind]).toEqual([at, market, kind]);
    }
  });

  it("follows each market's own daylight-saving date", () => {
    // London springs forward 2026-03-29 (07:00Z opens after), New York 2026-03-08, Chile falls back 2026-04-04.
    expect(iso(nextMarketOpenMs("london", ms("2026-03-27T09:00:00Z")))).toBe("2026-03-30T07:00:00.000Z");
    expect(iso(nextMarketOpenMs("london", ms("2026-03-26T09:00:00Z")))).toBe("2026-03-27T08:00:00.000Z");
    expect(iso(nextMarketOpenMs("nyse", ms("2026-03-06T15:00:00Z")))).toBe("2026-03-09T13:30:00.000Z");
    // Santiago falls back 2026-04-05: Thursday the 2nd is UTC−3; Good Friday is a holiday, so the next open is Monday's, UTC−4.
    expect(iso(nextMarketOpenMs("santiago", ms("2026-04-01T13:00:00Z")))).toBe("2026-04-02T12:30:00.000Z");
    expect(iso(nextMarketOpenMs("santiago", ms("2026-04-02T13:00:00Z")))).toBe("2026-04-06T13:30:00.000Z");
  });

  it("skips each market's holidays: London's boxing-day Monday, Santiago's Christmas, NYSE's Thanksgiving", () => {
    // LSE closed 2026-12-25 and 2026-12-28: from Thursday's open the next is Tuesday the 29th.
    expect(iso(nextMarketOpenMs("london", ms("2026-12-24T09:00:00Z")))).toBe("2026-12-29T08:00:00.000Z");
    // Chile closed 2026-12-25: Thursday the 24th's open, then Monday the 28th.
    expect(iso(nextMarketOpenMs("santiago", ms("2026-12-24T13:00:00Z")))).toBe("2026-12-28T12:30:00.000Z");
    // NYSE closed 2026-11-26.
    expect(iso(nextMarketOpenMs("nyse", ms("2026-11-25T15:00:00Z")))).toBe("2026-11-27T14:30:00.000Z");
  });

  it("lists the edges due between two instants, none twice", () => {
    const due = sessionEdgesBetween(ms("2026-12-04T07:59:00Z"), ms("2026-12-04T14:30:00Z"));
    expect(due.map((e) => `${e.market}:${e.kind}`)).toEqual(["london:open", "santiago:open", "nyse:open"]);
    expect(sessionEdgesBetween(ms("2026-12-04T14:30:00Z"), ms("2026-12-04T14:30:00Z"))).toEqual([]);
  });
});

describe("an edge that throws", () => {
  it("is run again on the next pass, with its same-instant sibling, and the edges before it are not", () => {
    // 2026-06-05, a Friday: Santiago and New York are both UTC−4, so their 09:30 opens are one instant.
    setSessionEdgesHandledUntilForTest(ms("2026-06-05T06:00:00Z"));
    const ran: string[] = [];
    let failSantiago = true;
    const runEdge = (edge: SessionEdge) => {
      if (edge.market === "santiago" && failSantiago) throw new Error("vitest edge broke");
      ran.push(`${edge.market}:${edge.kind}@${iso(edge.atMs)}`);
      return { droppedOffHours: 0 };
    };
    expect(() => runDueSessionEdges(new Date("2026-06-05T13:31:00Z"), runEdge)).toThrow("vitest edge broke");
    // New York's open runs before Santiago's at the shared instant.
    expect(ran).toEqual(["london:open@2026-06-05T07:00:00.000Z", "nyse:open@2026-06-05T13:30:00.000Z"]);

    failSantiago = false;
    ran.length = 0;
    expect(runDueSessionEdges(new Date("2026-06-05T13:32:00Z"), runEdge)).toBe(2);
    expect(ran).toEqual(["nyse:open@2026-06-05T13:30:00.000Z", "santiago:open@2026-06-05T13:30:00.000Z"]);

    ran.length = 0;
    expect(runDueSessionEdges(new Date("2026-06-05T13:33:00Z"), runEdge)).toBe(0);
    setSessionEdgesHandledUntilForTest(Date.now());
  });
});

describe("an open rolls its market's anchor", () => {
  it("drops what read that market's anchor, announces it and asks the warmer to rewarm", () => {
    resetLiveQuotesStampForTest("2026-12-04T00:00:00.000Z");
    const rewarm = vi.fn();
    setSessionEdgeListener(rewarm);
    getAggregationCached("daily.series|vitest-edges-london", () => {
      noteDayAnchorRead("london");
      return 1;
    });
    getAggregationCached("daily.series|vitest-edges-nyse", () => {
      noteDayAnchorRead("nyse");
      return 1;
    });
    const edge = nextSessionEdge(ms("2026-12-04T07:00:00Z"));
    expect(edge.market).toBe("london");
    runSessionEdge(edge, new Date(edge.atMs));
    expect(aggregationCacheHasForTest("daily.series|vitest-edges-london")).toBe(false);
    expect(aggregationCacheHasForTest("daily.series|vitest-edges-nyse")).toBe(true);
    expect(liveQuoteMovesSince("2026-12-04T00:00:00.000Z")?.anchors).toEqual(["london"]);
    expect(rewarm).toHaveBeenCalledTimes(1);
  });
});
