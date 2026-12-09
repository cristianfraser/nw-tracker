import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db } from "./db.js";
import { snapshotTables } from "./test/snapshotTables.js";
import { cardFrameOwedIn, cardNativeValueInUnit, cardValueInUnit } from "./cardValueInUnit.js";
import { getVitestSantanderCcMasterAccountId } from "./test/vitestDbSeed.js";
import { clpToUnitAt, convertValue, pastValueRateLookup } from "./valueConvert.js";

const restoreTables = snapshotTables(["fx_daily", "fx_daily_bid_ask"]);
afterAll(() => restoreTables());

// A past day with a stored mid 1000, bid (sell) 990, ask (buy) 1010; 1990 has no rates at all.
const P = "2000-01-04";
const NONE = "1990-01-02";

beforeAll(() => {
  db.prepare(`INSERT OR REPLACE INTO fx_daily (date, clp_per_usd) VALUES (?, 1000)`).run(P);
  db.prepare(
    `INSERT OR REPLACE INTO fx_daily_bid_ask (date, buy_clp_per_usd, sell_clp_per_usd, source) VALUES (?, 1010, 990, 'manual')`
  ).run(P);
});

describe("convertValue / clpToUnitAt", () => {
  it("converts a past day at the side that closes the position", () => {
    expect(convertValue(10, "usd", "clp", P, "asset")).toBeCloseTo(9900, 6);
    expect(convertValue(10, "usd", "clp", P, "debt")).toBeCloseTo(10100, 6);
    expect(convertValue(1010, "clp", "usd", P, "asset")).toBeCloseTo(1, 9);
    expect(convertValue(990, "clp", "usd", P, "debt")).toBeCloseTo(1, 9);
    expect(convertValue(10, "usd", "clp", NONE, "asset")).toBeNull();
    expect(convertValue(0, "usd", "clp", NONE, "asset")).toBe(0);
    expect(convertValue(7, "usd", "usd", NONE, "asset")).toBe(7);
  });

  it("clpToUnitAt keeps pesos, reads the asset side by default and the debt side on request", () => {
    expect(clpToUnitAt(5000, NONE, "clp")).toBe(5000);
    expect(clpToUnitAt(1010, P, "usd")).toBeCloseTo(1, 9);
    expect(clpToUnitAt(990, P, "usd", { side: "debt" })).toBeCloseTo(1, 9);
    expect(clpToUnitAt(1010, NONE, "usd")).toBeNull();
  });
});

describe("pastValueRateLookup", () => {
  it("is 1 for the same currency, the stored side rate for a past day, null without one", () => {
    expect(pastValueRateLookup("usd", "usd", "asset")(P)).toBe(1);
    expect(pastValueRateLookup("usd", "usd", "asset")("2999-01-01")).toBe(1);
    const lookup = pastValueRateLookup("usd", "clp", "asset");
    expect(lookup(P)).toBeCloseTo(990, 6);
    expect(lookup(P)).toBeCloseTo(990, 6);
    expect(lookup(NONE)).toBeNull();
  });

  it("refuses today and later days", () => {
    expect(() => pastValueRateLookup("usd", "clp", "asset")("2999-01-01")).toThrow(
      "pastValueRateLookup: 2999-01-01 is not before Chile today"
    );
  });
});

describe("card value in a unit", () => {
  const card = getVitestSantanderCcMasterAccountId();
  if (card == null) throw new Error("vitest credit card fixture is missing");

  it("a card with no walk converts the handed-in quantity: owed at the debt side, in credit at the asset side", () => {
    expect(cardValueInUnit(card, 990, P, "usd")).toBeCloseTo(1, 9);
    expect(cardValueInUnit(card, -1010, P, "usd")).toBeCloseTo(-1, 9);
    expect(cardNativeValueInUnit(card, { value: 990, currency: "clp" }, P, "clp")).toBe(990);
    expect(cardValueInUnit(card, 500, NONE, "usd")).toBeNull();
  });

  it("cardFrameOwedIn leaves a null or same-frame amount alone and converts the rest at the debt side", () => {
    expect(cardFrameOwedIn(null, "clp", "usd", P)).toBeNull();
    expect(cardFrameOwedIn(500, "clp", "clp", NONE)).toBe(500);
    expect(cardFrameOwedIn(990, "clp", "usd", P)).toBeCloseTo(1, 9);
    expect(cardFrameOwedIn(-1010, "clp", "usd", P)).toBeCloseTo(-1, 9);
    expect(cardFrameOwedIn(-990, "clp", "usd", P, "debt")).toBeCloseTo(-1, 9);
    expect(cardFrameOwedIn(990, "clp", "usd", NONE)).toBeNull();
  });
});
