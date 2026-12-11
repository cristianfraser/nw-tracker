import { afterEach, describe, expect, it } from "vitest";
import { aggregationCacheHasForTest, buildHistoryTierValue, clearAggregationCache, getAggregationCached, invalidateMarketDataAggregations, liveTierCached, publishLiveInputChange } from "./cacheRegistry.js";
import {
  cacheDepNodeAffected,
  cacheDepNodeLiveInputs,
  linkCacheDepNode,
  newCacheDepNode,
  noteDayAnchorRead,
  runInCacheDepNode,
  noteLiveFxRead,
  noteLiveTickerRead,
} from "./cacheDependencies.js";

afterEach(() => clearAggregationCache());

const noMoves = { tickers: new Set<string>(), fx: new Set<string>() };

describe("cache dependencies", () => {
  it("a node is affected through any linked child, cycles included", () => {
    const leaf = newCacheDepNode();
    leaf.tickers.add("BTC-USD");
    const mid = newCacheDepNode();
    mid.children.add(leaf);
    const top = newCacheDepNode();
    top.children.add(mid);
    mid.children.add(top); // a cycle must not loop
    const other = newCacheDepNode();
    other.fx.add("USD_CLP");
    const moves = { tickers: new Set(["BTC-USD"]), fx: new Set<string>() };
    const memo = new Map();
    expect(cacheDepNodeAffected(top, moves, memo)).toBe(true);
    expect(cacheDepNodeAffected(other, moves, memo)).toBe(false);
    expect(cacheDepNodeAffected(other, { tickers: new Set<string>(), fx: new Set(["USD_CLP"]) }, new Map())).toBe(true);
    expect(cacheDepNodeAffected(top, noMoves, new Map())).toBe(false);
  });

  it("a scoped live tick drops only the entries that read a moved price, through nested hits", () => {
    // Keys under prefixes an unscoped tick drops.
    const coin = () => getAggregationCached("daily.series|t:coin", () => (noteLiveTickerRead("btc-usd"), 1));
    const dollar = () => getAggregationCached("daily.series|t:dollar", () => (noteLiveFxRead("USD_CLP"), 2));
    const plain = () => getAggregationCached("daily.series|t:plain", () => 3);
    // Built after `coin` is already cached: depends on it through the hit.
    coin();
    const parent = () => getAggregationCached("daily.series|t:parent", () => coin() + plain());
    // A live-tier memo passes its reads on to entries built on a later hit.
    liveTierCached("t", "k", () => (noteLiveTickerRead("ETH-USD"), 0));
    const viaLiveTier = () => getAggregationCached("daily.series|t:live", () => liveTierCached("t", "k", () => 9));
    dollar();
    parent();
    viaLiveTier();

    invalidateMarketDataAggregations("live_tail", { tickers: new Set(["BTC-USD"]), fx: new Set<string>() });
    expect(aggregationCacheHasForTest("daily.series|t:coin")).toBe(false);
    expect(aggregationCacheHasForTest("daily.series|t:parent")).toBe(false);
    expect(aggregationCacheHasForTest("daily.series|t:plain")).toBe(true);
    expect(aggregationCacheHasForTest("daily.series|t:dollar")).toBe(true);
    expect(aggregationCacheHasForTest("daily.series|t:live")).toBe(true);

    invalidateMarketDataAggregations("live_tail", { tickers: new Set(["ETH-USD"]), fx: new Set(["USD_CLP"]) });
    expect(aggregationCacheHasForTest("daily.series|t:dollar")).toBe(false);
    expect(aggregationCacheHasForTest("daily.series|t:live")).toBe(false);
    expect(aggregationCacheHasForTest("daily.series|t:plain")).toBe(true);
  });

  it("a day anchor move drops the entries that read that market's anchor, through nested hits, and no others", () => {
    const inner = getAggregationCached("daily.series|vitest-anchor-inner", () => {
      noteDayAnchorRead("london");
      return { v: 1 };
    });
    const outer = () =>
      getAggregationCached("daily.series|vitest-anchor-outer", () => ({
        inner: getAggregationCached("daily.series|vitest-anchor-inner", () => ({ v: 2 })),
      }));
    expect(inner).toEqual({ v: 1 });
    outer();
    const unrelated = getAggregationCached("daily.series|vitest-anchor-other", () => {
      noteDayAnchorRead("nyse");
      return 1;
    });
    expect(unrelated).toBe(1);
    publishLiveInputChange("2026-12-07T08:00:00.000Z", { anchors: ["london"] });
    expect(aggregationCacheHasForTest("daily.series|vitest-anchor-inner")).toBe(false);
    expect(aggregationCacheHasForTest("daily.series|vitest-anchor-outer")).toBe(false);
    expect(aggregationCacheHasForTest("daily.series|vitest-anchor-other")).toBe(true);
  });

  it("names every market a node or its children read, and ignores a read outside a node", () => {
    noteDayAnchorRead("santiago"); // no node: a no-op
    const parent = newCacheDepNode();
    const child = newCacheDepNode();
    runInCacheDepNode(parent, () => {
      noteDayAnchorRead("nyse");
      runInCacheDepNode(child, () => noteDayAnchorRead("london"));
      linkCacheDepNode(child);
    });
    expect([...cacheDepNodeLiveInputs(parent).anchors].sort()).toEqual(["london", "nyse"]);
    expect(cacheDepNodeLiveInputs(newCacheDepNode()).anchors.size).toBe(0);
  });

  it("keeps what an unscoped tick keeps and never drops more", () => {
    getAggregationCached("depto.ledger|t", () => (noteLiveTickerRead("BTC-USD"), 1));
    invalidateMarketDataAggregations("live_tail", { tickers: new Set(["BTC-USD"]), fx: new Set(["USD_CLP"]) });
    expect(aggregationCacheHasForTest("depto.ledger|t")).toBe(true);
  });

  it("a history-tier build that reads a live input throws", () => {
    expect(buildHistoryTierValue("plain", () => 1)).toBe(1);
    expect(() => buildHistoryTierValue("dollar", () => (noteLiveFxRead("USD_CLP"), 1))).toThrow(/read a live input/);
    // Through a cached part it hit, too.
    getAggregationCached("daily.series|t:coin-part", () => (noteLiveTickerRead("BTC-USD"), 1));
    expect(() =>
      buildHistoryTierValue("via a part", () => getAggregationCached("daily.series|t:coin-part", () => 0))
    ).toThrow(/read a live input/);
  });
});
