import { describe, expect, it } from "vitest";
import {
  attachLiveInputs,
  liveInputsOf,
  parseLiveInputs,
  queryReadsMovedPrice,
  shareKeepingLiveInputs,
  type LiveQuoteMoves,
} from "./liveInputs";

const moves = (over: Partial<LiveQuoteMoves>): LiveQuoteMoves => ({
  all: false,
  tickers: [],
  fx: [],
  dimming: false,
  data: false,
  mode: false,
  anchors: [],
  ...over,
});

describe("parseLiveInputs", () => {
  it("reads tickers and the special inputs", () => {
    const inputs = parseLiveInputs("$dimming,$fx,BTC-USD,spy");
    expect(inputs?.fx).toEqual(new Set(["USD_CLP"]));
    expect(inputs?.dimming).toBe(true);
    expect([...(inputs?.tickers ?? [])]).toEqual(["BTC-USD", "SPY"]);
  });
});

describe("off-hours inputs", () => {
  it("refetches what read the setting when it switches, and an off-hours price on its own token", () => {
    const stock = attachLiveInputs({ rows: [] }, parseLiveInputs("$mode,SPY,SPY@OH"));
    const sidebar = attachLiveInputs({ rows: [] }, parseLiveInputs("none"));
    expect(queryReadsMovedPrice(stock, moves({ mode: true }))).toBe(true);
    expect(queryReadsMovedPrice(sidebar, moves({ mode: true }))).toBe(false);
    expect(queryReadsMovedPrice(stock, moves({ tickers: ["SPY@OH"] }))).toBe(true);
    const regularOnly = attachLiveInputs({ rows: [] }, parseLiveInputs("SPY"));
    expect(queryReadsMovedPrice(regularOnly, moves({ tickers: ["SPY@OH"] }))).toBe(false);
  });
});

describe("queryReadsMovedPrice", () => {
  const spyPage = attachLiveInputs({ rows: [] }, parseLiveInputs("SPY"));
  const usdPage = attachLiveInputs({ rows: [] }, parseLiveInputs("$fx,VEA"));
  const staticPage = attachLiveInputs({ rows: [] }, parseLiveInputs("none"));

  it("refetches only what read a moved price", () => {
    expect(queryReadsMovedPrice(spyPage, moves({ tickers: ["spy"] }))).toBe(true);
    expect(queryReadsMovedPrice(spyPage, moves({ tickers: ["BTC-USD"] }))).toBe(false);
    expect(queryReadsMovedPrice(usdPage, moves({ fx: ["USD_CLP"] }))).toBe(true);
    expect(queryReadsMovedPrice(spyPage, moves({ fx: ["USD_CLP"] }))).toBe(false);
    expect(queryReadsMovedPrice(staticPage, moves({ tickers: ["SPY"], fx: ["USD_CLP"], dimming: true }))).toBe(false);
  });

  it("refetches every query on a data write, even one that read no price", () => {
    expect(queryReadsMovedPrice(staticPage, moves({ data: true }))).toBe(true);
    expect(queryReadsMovedPrice(spyPage, moves({ data: true }))).toBe(true);
  });

  it("refetches a euro page only when EUR/USD moves", () => {
    const eurPage = attachLiveInputs({ rows: [] }, parseLiveInputs("$fx:EUR_USD"));
    expect(queryReadsMovedPrice(eurPage, moves({ fx: ["EUR_USD"] }))).toBe(true);
    expect(queryReadsMovedPrice(eurPage, moves({ fx: ["USD_CLP"] }))).toBe(false);
    expect(queryReadsMovedPrice(usdPage, moves({ fx: ["EUR_USD"] }))).toBe(false);
  });

  it("refetches the readers of a market whose live day anchor rolled", () => {
    const london = attachLiveInputs({}, parseLiveInputs("$anchor:london,VOD.L"));
    const nyse = attachLiveInputs({}, parseLiveInputs("$anchor:nyse"));
    expect(queryReadsMovedPrice(london, moves({ anchors: ["london"] }))).toBe(true);
    expect(queryReadsMovedPrice(nyse, moves({ anchors: ["london"] }))).toBe(false);
    expect(queryReadsMovedPrice(nyse, moves({}))).toBe(false);
    // An older server's answer names no anchors.
    expect(queryReadsMovedPrice(nyse, { ...moves({}), anchors: undefined })).toBe(false);
  });

  it("refetches the dimming's readers when it changes", () => {
    const dimmed = attachLiveInputs({}, parseLiveInputs("$dimming"));
    expect(queryReadsMovedPrice(dimmed, moves({ dimming: true }))).toBe(true);
  });

  it("refetches everything on an everything-moved, and unknown inputs on any move", () => {
    expect(queryReadsMovedPrice(staticPage, moves({ all: true }))).toBe(true);
    expect(queryReadsMovedPrice({ rows: [] }, moves({ tickers: ["SPY"] }))).toBe(true);
    expect(queryReadsMovedPrice(42, moves({ tickers: ["SPY"] }))).toBe(true);
  });
});

describe("shareKeepingLiveInputs", () => {
  it("keeps the new inputs when the new data equals the old", () => {
    const oldData = attachLiveInputs({ a: 1 }, parseLiveInputs("SPY"));
    const newData = attachLiveInputs({ a: 1 }, parseLiveInputs("SPY,VEA"));
    const shared = shareKeepingLiveInputs(oldData, newData);
    expect(shared).toBe(oldData);
    expect([...(liveInputsOf(shared)?.tickers ?? [])]).toEqual(["SPY", "VEA"]);
  });

  it("keeps them on a partly shared object and on arrays", () => {
    const oldData = attachLiveInputs({ a: { x: 1 }, b: 1 }, parseLiveInputs("SPY"));
    const newData = attachLiveInputs({ a: { x: 1 }, b: 2 }, parseLiveInputs("$fx"));
    expect(liveInputsOf(shareKeepingLiveInputs(oldData, newData))?.fx.has("USD_CLP")).toBe(true);
    const oldList = attachLiveInputs([1, 2], parseLiveInputs("SPY"));
    const newList = attachLiveInputs([1, 2], parseLiveInputs("none"));
    expect(liveInputsOf(shareKeepingLiveInputs(oldList, newList))?.tickers.size).toBe(0);
  });

  it("leaves the payload's own fields as they are", () => {
    const data = attachLiveInputs({ a: 1 }, parseLiveInputs("SPY"));
    expect(Object.keys(data)).toEqual(["a"]);
    expect(JSON.stringify(data)).toBe('{"a":1}');
  });
});
