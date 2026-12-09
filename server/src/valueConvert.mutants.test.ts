import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db } from "./db.js";
import { snapshotTables } from "./test/snapshotTables.js";
import { clearAggregationCache } from "./cacheRegistry.js";
import { writeCcOwedAnchor } from "./ccCreditCardValuations.js";
import { cardFrameOwedIn, cardNativeValueInUnit, cardValueInUnit } from "./cardValueInUnit.js";
import { getVitestSantanderCcMasterAccountId } from "./test/vitestDbSeed.js";
import { clpToUnitAt, convertValue, pastValueRateLookup } from "./valueConvert.js";

const restoreTables = snapshotTables(["fx_daily", "fx_daily_bid_ask", "eur_daily"]);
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

describe("card value in a unit, with an owed walk on file", () => {
  // A card billing in euros whose walk holds two sub-balances: 200 euros and 5000 pesos on P
  // (EUR/CLP 1100, no spread: 225000 pesos); on NONE the same quantities but no EUR/CLP rate exists.
  let accountId = 0;

  beforeAll(() => {
    db.prepare(`INSERT OR REPLACE INTO eur_daily (date, clp_per_eur) VALUES (?, 1100)`).run(P);
    const leaf = db
      .prepare(`SELECT id FROM asset_groups WHERE slug LIKE '%__credit_card' OR slug LIKE 'credit_cards__%' LIMIT 1`)
      .get() as { id: number } | undefined;
    if (!leaf) throw new Error("no credit-card asset group in the test database");
    accountId = Number(
      db
        .prepare(
          `INSERT INTO accounts (asset_group_id, name, notes, import_key)
           VALUES (?, 'Vitest · card walk in a unit', 'vitest-card-walk-unit', 'credit_card_master|euronova|vitest-walk-unit')`
        )
        .run(leaf.id).lastInsertRowid
    );
    db.prepare(
      `INSERT INTO credit_card_account_config (account_id, card_last4, billing_cycle_start_day, billing_cycle_end_day, issuer)
       VALUES (?, '4402', 16, 15, 'euronova')`
    ).run(accountId);
    for (const day of [P, NONE]) writeCcOwedAnchor(accountId, day, { eur: 200, clp: 5000 });
    clearAggregationCache();
  });

  afterAll(() => {
    db.prepare(`DELETE FROM cc_owed_anchors WHERE account_id = ?`).run(accountId);
    db.prepare(`DELETE FROM credit_card_account_config WHERE account_id = ?`).run(accountId);
    db.prepare(`DELETE FROM accounts WHERE id = ?`).run(accountId);
  });

  it("a peso value in pesos is the value handed in; any other currency handed in is replaced by the walk", () => {
    expect(cardNativeValueInUnit(accountId, { value: 777, currency: "clp" }, P, "clp")).toBe(777);
    expect(cardNativeValueInUnit(accountId, { value: 777, currency: "usd" }, P, "clp")).toBeCloseTo(225_000, 6);
    expect(cardNativeValueInUnit(accountId, { value: 777, currency: "clp" }, P, "eur")).toBeCloseTo(200 + 5000 / 1100, 6);
  });

  it("converts every sub-balance of the walk on its own and is null when one has no rate", () => {
    expect(cardValueInUnit(accountId, 0, P, "eur")).toBeCloseTo(200 + 5000 / 1100, 6);
    expect(cardValueInUnit(accountId, 0, NONE, "eur")).toBeNull();
  });
});
