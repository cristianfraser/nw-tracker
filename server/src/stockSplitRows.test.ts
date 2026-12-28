import { afterAll, beforeEach, afterEach, describe, expect, it } from "vitest";
import { accountMarkClpSeriesOnGrid, accountMarkClpSeriesOnGridUncached, accountValueSeriesOnGrid } from "./accountMarkDailyCache.js";
import { hasOpenAppMessage } from "./appMessages.js";
import { computeEquityMtmClp, equityShareUnitsThroughYmd } from "./brokerageEquityMtm.js";
import { clearAggregationCache } from "./cacheRegistry.js";
import { db } from "./db.js";
import { equityBrokerHoldings } from "./equityBrokerHoldings.js";
import { recordEquitySplit, settleAllStockSplitRows } from "./equitySplits.js";
import { loadEquityTaxLotEvents } from "./equityTaxLotEvents.js";
import { createMovementForAccount } from "./movementCreate.js";
import {
  deleteMovements,
  insertMovement,
  promoteSingleLegToTransfer,
  restateMovementDay,
  restateMovementKind,
  setMovementUnits,
  settleStockSplitRows,
} from "./movementWrites.js";
import { positionOpeningHolding, recordBrokerStatedUnits, removePositionOpeningByHand, settlePositionOpening, supplyPositionOpeningByHand, uncountedEntrySplitDay } from "./positionOpeningHoldings.js";
import { reportPositionOpeningsOfAccount, reportPositionOpeningsOfTicker } from "./positionOpeningCondition.js";
import { reportSplitNoticeDifferences, splitNoticeConditionKey } from "./splitNoticeCondition.js";
import { realizeTaxLots } from "./taxLots.js";
import { APP_EVIDENCE } from "./flows/movementEvidence.js";

const TICKER = "VTSPLROW.SN";
const EX = "2026-02-12";
let stock = 0;
let cashA = 0;
let cashB = 0;
let leafSlug = "";

beforeEach(() => {
  const leaf = db.prepare(`SELECT id, slug FROM asset_groups WHERE slug LIKE 'brokerage_acciones__%' LIMIT 1`).get() as { id: number; slug: string };
  leafSlug = leaf.slug;
  const account = (name: string, ticker: string | null) =>
    Number(db.prepare(`INSERT INTO accounts (asset_group_id, name, equity_ticker) VALUES (?, ?, ?)`).run(leaf.id, `vitest split rows ${name}`, ticker).lastInsertRowid);
  stock = account("stock", TICKER);
  cashA = account("cash A", null);
  cashB = account("cash B", null);
});

afterEach(() => {
  for (const id of [stock, cashA, cashB]) db.prepare(`DELETE FROM movements WHERE ? IN (account_id, from_account_id, to_account_id)`).run(id);
  for (const id of [stock, cashA, cashB]) db.prepare(`DELETE FROM accounts WHERE id = ?`).run(id);
  db.prepare(`DELETE FROM equity_splits WHERE ticker = ?`).run(TICKER);
  db.prepare(`DELETE FROM equity_daily WHERE ticker = ?`).run(TICKER);
  db.prepare(`DELETE FROM app_messages WHERE condition_key = ?`).run(splitNoticeConditionKey(stock, EX));
});

afterAll(() => clearAggregationCache());

const buy = (on: string, units: number, cash = cashA) =>
  insertMovement({ fromAccountId: cash, toAccountId: stock, amount: 1000, currency: "clp", occurredOn: on, unitsDelta: units, flowKind: "stock_buy", evidence: APP_EVIDENCE });
const sell = (on: string, units: number, cash = cashA) =>
  insertMovement({ fromAccountId: stock, toAccountId: cash, amount: 1000, currency: "clp", occurredOn: on, unitsDelta: units, flowKind: "stock_sell", evidence: APP_EVIDENCE });
const split = (numerator: number, denominator = 1, ex_date = EX) =>
  recordEquitySplit({ ticker: TICKER, ex_date, numerator, denominator, source: "yahoo" });
const splitRows = () =>
  db
    .prepare(`SELECT occurred_on AS day, units_delta AS units FROM movements WHERE account_id = ? AND flow_kind = 'stock_split' ORDER BY occurred_on`)
    .all(stock) as { day: string; units: number }[];
const held = () => equityShareUnitsThroughYmd(stock, "2026-12-01");
const totalChanges = () => db.prepare(`SELECT total_changes()`).pluck().get() as number;

describe("a position's split rows", () => {
  it("are resized by a purchase from before the split that arrives after it", () => {
    buy("2026-02-10", 2);
    split(10);
    expect(held()).toBe(20);
    const { id } = db.prepare(`SELECT id FROM movements WHERE account_id = ? AND flow_kind = 'stock_split'`).get(stock) as { id: number };
    buy("2026-02-02", 2);
    expect(held()).toBe(40);
    expect(splitRows()).toEqual([{ day: EX, units: 36 }]);
    // The same row, its text with it.
    expect(db.prepare(`SELECT note FROM movements WHERE id = ?`).pluck().get(id)).toBe(`Split 10:1 (${TICKER}): 4 → 40 shares`);
  });

  it("follow a purchase typed by hand, in the shares bought that day", () => {
    buy("2026-02-10", 2);
    split(10);
    db.prepare(`UPDATE accounts SET asset_group_id = (SELECT id FROM asset_groups WHERE slug = 'cash_eqs__cash_savings__broker_usd__usd') WHERE id = ?`).run(cashB);
    const out = createMovementForAccount(stock, {
      occurred_on: "2026-02-03", amount: 500, currency: "usd", units_delta: 3, flow_kind: "stock_buy", counterpart_account_id: cashB, counterpart_role: "from",
    } as Parameters<typeof createMovementForAccount>[1]);
    expect(out).toMatchObject({ ok: true });
    expect(held()).toBe(50);
  });

  it("follow a deleted, re-sized, re-dated, re-kinded and promoted movement", () => {
    const first = buy("2026-02-02", 4);
    const second = buy("2026-02-10", 2);
    split(3);
    expect(splitRows()).toEqual([{ day: EX, units: 12 }]);
    setMovementUnits(first, 5);
    expect(splitRows()).toEqual([{ day: EX, units: 14 }]);
    restateMovementDay(second, "2026-02-13");
    expect(splitRows()).toEqual([{ day: EX, units: 10 }]);
    restateMovementDay(second, "2026-02-11");
    deleteMovements([first]);
    expect(splitRows()).toEqual([{ day: EX, units: 4 }]);
    const line = insertMovement({ accountId: cashA, amount: -1000, currency: "clp", occurredOn: "2026-02-04", evidence: APP_EVIDENCE });
    promoteSingleLegToTransfer(line, { fromAccountId: cashA, toAccountId: stock, note: null, evidence: "kept", unitsDelta: 1, occurredOn: null });
    expect(splitRows()).toEqual([{ day: EX, units: 4 }]);
    restateMovementKind(line, "stock_buy");
    expect(splitRows()).toEqual([{ day: EX, units: 6 }]);
    deleteMovements([second, line]);
    expect(splitRows()).toEqual([]);
  });

  it("chain over several splits, a reverse one included", () => {
    buy("2026-02-10", 6);
    split(3);
    split(1, 4, "2026-03-12");
    expect(splitRows()).toEqual([{ day: EX, units: 12 }, { day: "2026-03-12", units: -13.5 }]);
    buy("2026-02-02", 2);
    buy("2026-03-02", 4);
    // (6 + 2) × 3 = 24, + 4 = 28, ÷ 4 = 7.
    expect(splitRows()).toEqual([{ day: EX, units: 16 }, { day: "2026-03-12", units: -21 }]);
    expect(held()).toBe(7);
  });

  it("are none for a position sold out before the split, and go when a sale shows it was", () => {
    buy("2026-02-02", 5);
    split(2);
    expect(splitRows()).toEqual([{ day: EX, units: 5 }]);
    sell("2026-02-11", 5);
    expect(splitRows()).toEqual([]);
    expect(held()).toBe(0);
  });

  it("leave out a purchase of the split's own day, at every broker, whichever row came first", () => {
    buy(EX, 7, cashB);
    buy("2026-02-10", 2);
    split(10);
    expect(splitRows()).toEqual([{ day: EX, units: 18 }]);
    expect(equityBrokerHoldings(stock, EX, null).map((h) => [h.cash_account_id, h.units])).toEqual([[cashA, 20], [cashB, 7]]);
  });

  it("are not touched where the ledger already agrees", () => {
    buy("2026-02-02", 1.234567891);
    split(3);
    const before = totalChanges();
    expect(settleStockSplitRows(stock)).toMatchObject([{ status: "present" }]);
    expect(settleAllStockSplitRows().filter((r) => r.account_id === stock)).toEqual([]);
    expect(split(3).status).toBe("unchanged");
    expect(totalChanges()).toBe(before);
  });

  it("carry into the tax lots of the purchase that arrived late", () => {
    buy("2026-02-10", 2);
    split(10);
    buy("2026-02-02", 2);
    const { openLots } = realizeTaxLots(loadEquityTaxLotEvents(stock).events, "fifo");
    expect(openLots.map((l) => [l.acquiredOn, l.units, l.cost])).toEqual([["2026-02-02", 20, 1000], ["2026-02-10", 20, 1000]]);
  });

  it("are settled by a write on the split's own day or before it, and left alone by a later one", () => {
    const late = buy("2026-02-20", 2);
    split(10);
    restateMovementDay(late, EX);
    expect(splitRows()).toEqual([]);
    restateMovementDay(late, "2026-02-11");
    expect(splitRows()).toEqual([{ day: EX, units: 18 }]);
    const row = db.prepare(`SELECT id FROM movements WHERE account_id = ? AND flow_kind = 'stock_split'`).pluck().get(stock) as number;
    deleteMovements([row]);
    expect(splitRows()).toEqual([{ day: EX, units: 18 }]);
    restateMovementDay(late, "2026-02-20");
    expect(splitRows()).toEqual([]);
    restateMovementDay(late, "2026-02-01");
    expect(splitRows()).toEqual([{ day: EX, units: 18 }]);
  });

  it("go back with the caller's transaction", () => {
    buy("2026-02-10", 2);
    split(10);
    expect(() =>
      db.transaction(() => {
        buy("2026-02-02", 2);
        expect(splitRows()).toEqual([{ day: EX, units: 36 }]);
        throw new Error("the import failed");
      })()
    ).toThrow("the import failed");
    expect(splitRows()).toEqual([{ day: EX, units: 18 }]);
  });

  it("written by the sweep alone move the cached past days in every unit", () => {
    const bars: [string, number][] = [["2026-02-10", 1000], ["2026-02-11", 1000], [EX, 1000], ["2026-02-13", 1100]];
    for (const [d, c] of bars) db.prepare(`INSERT INTO equity_daily (ticker, trade_date, close, currency) VALUES (?, ?, ?, 'clp')`).run(TICKER, d, c);
    buy("2026-02-10", 2);
    db.prepare(`INSERT INTO equity_splits (ticker, ex_date, numerator, denominator, source, recorded_at) VALUES (?, ?, 10, 1, 'yahoo', '2026-02-12T12:00:00Z')`).run(TICKER, EX);
    const ref = { account_id: stock, bucket_slug: leafSlug };
    const grid = ["2026-02-11", EX, "2026-02-13"];
    const past = () => grid.map((d) => computeEquityMtmClp(stock, d));
    const usd = () => accountValueSeriesOnGrid(ref, grid, "usd");
    expect(accountMarkClpSeriesOnGrid(ref, grid)).toEqual([20_000, 2000, 2200]);
    expect(past()).toEqual([20_000, 2000, 2200]);
    const before = usd();
    expect(settleAllStockSplitRows().filter((r) => r.account_id === stock)).toMatchObject([{ status: "written" }]);
    expect(accountMarkClpSeriesOnGrid(ref, grid)).toEqual([20_000, 20_000, 22_000]);
    expect(past()).toEqual([20_000, 20_000, 22_000]);
    const after = usd();
    expect(after[0]).toBe(before[0]);
    for (const i of [1, 2]) expect(after[i]! / before[i]!).toBeCloseTo(10, 9);
  });

  it("move the cached past days when a late purchase resizes them", () => {
    const bars: [string, number][] = [["2026-02-02", 1000], ["2026-02-10", 1000], ["2026-02-11", 1000], [EX, 100], ["2026-02-13", 110]];
    for (const [d, c] of bars) db.prepare(`INSERT INTO equity_daily (ticker, trade_date, close, currency) VALUES (?, ?, ?, 'clp')`).run(TICKER, d, c);
    buy("2026-02-10", 2);
    split(10);
    const ref = { account_id: stock, bucket_slug: leafSlug };
    const grid = ["2026-02-10", "2026-02-11", EX, "2026-02-13"];
    expect(accountMarkClpSeriesOnGrid(ref, grid)).toEqual([2000, 2000, 2000, 2200]);
    buy("2026-02-02", 2);
    expect(accountMarkClpSeriesOnGrid(ref, grid)).toEqual([4000, 4000, 4000, 4400]);
    expect(accountMarkClpSeriesOnGridUncached(ref, grid)).toEqual([4000, 4000, 4000, 4400]);
  });
});

describe("shares held before the first document, beside a split", () => {
  const settled = () => {
    settlePositionOpening(stock, cashA);
    const before = totalChanges();
    const row = settlePositionOpening(stock, cashA);
    expect(totalChanges()).toBe(before);
    return row;
  };

  it("settle at once: neither the entry nor the split row follows the other", () => {
    // 3 sold with none on file, 2 bought, 2:1, 6 sold: 4 held on the first sale's day explain it all.
    sell("2026-02-02", 3);
    buy("2026-02-04", 2);
    split(2);
    sell("2026-02-20", 6);
    expect(settled()).toMatchObject({ basis: "implied", units: 4 });
    expect(splitRows()).toEqual([{ day: EX, units: 3 }]);
    expect(held()).toBe(0);
  });

  it("no longer count as proved by a sale the split explains, once the split is recorded", () => {
    buy("2026-02-02", 2);
    sell("2026-02-20", 15);
    expect(settled()).toMatchObject({ basis: "implied", units: 13 });
    split(10);
    expect(positionOpeningHolding(stock)).toBeNull();
    expect(splitRows()).toEqual([{ day: EX, units: 18 }]);
    expect(held()).toBe(5);
  });

  it("are sized by the broker's read after the split, in the shares of the first document's day", () => {
    insertMovement({ fromAccountId: stock, toAccountId: cashA, amount: 1000, currency: "clp", occurredOn: "2026-02-02", flowKind: "dividend_payout", evidence: APP_EVIDENCE });
    buy("2026-02-04", 2);
    split(10);
    buy("2026-02-20", 1);
    expect(settled()).toMatchObject({ basis: "none", units: 0 });
    // (3 + 2) × 10 + 1.
    expect(recordBrokerStatedUnits(stock, 51, "2026-02-25", cashA)).toMatchObject({ basis: "broker_read", units: 3 });
    expect(settled()).toMatchObject({ basis: "broker_read", units: 3 });
    expect(splitRows()).toEqual([{ day: EX, units: 45 }]);
    expect(held()).toBe(51);
  });

  it("take a person's count of the purchase day, multiplied by the split", () => {
    buy("2026-02-04", 2);
    split(10);
    sell("2026-02-20", 50);
    expect(settled()).toMatchObject({ basis: "implied", units: 30 });
    expect(() => supplyPositionOpeningByHand(stock, { units: 2, acquired_on: "2026-02-01", cost: null, cost_currency: null })).toThrow(/at least 3 shares/);
    expect(supplyPositionOpeningByHand(stock, { units: 3, acquired_on: "2026-02-01", cost: null, cost_currency: null })).toMatchObject({ basis: "manual", units: 3 });
    expect(splitRows()).toEqual([{ day: EX, units: 45 }]);
    expect(held()).toBe(0);
  });
});

describe("a person's count with no purchase day, beside a split", () => {
  const supply = (units: number, acquired_on: string) => supplyPositionOpeningByHand(stock, { units, acquired_on, cost: null, cost_currency: null });
  /** A row as one typed before the purchase day was required: no write path makes it any more. */
  const onFileUndated = (units: number, statedOn: string) => {
    db.prepare(`INSERT INTO position_opening_holdings (account_id, basis, units, manual_units, manual_stated_on) VALUES (?, 'none', 0, ?, ?)`).run(stock, units, statedOn);
    settlePositionOpening(stock);
  };

  it("is multiplied by a split that came after it was typed", () => {
    buy("2026-02-04", 2);
    onFileUndated(3, "2026-02-08");
    split(10);
    expect(positionOpeningHolding(stock)).toMatchObject({ basis: "manual", units: 3 });
    expect(held()).toBe(50);
  });

  it("does not count while a split had happened by then: neither side of it is guessed, and the purchase day settles it", () => {
    buy("2026-02-04", 2);
    onFileUndated(3, "2026-02-20");
    expect(held()).toBe(5);
    split(10);
    const row = positionOpeningHolding(stock)!;
    expect(row).toMatchObject({ basis: "none", units: 0, closed_at: null, manual_units: 3 });
    expect(uncountedEntrySplitDay(row)).toBe(EX);
    expect(held()).toBe(20);
    supply(3, "2026-02-01");
    expect(held()).toBe(50);
  });

  it("stops counting when an older document moves its day before the split", () => {
    buy("2026-02-16", 2);
    split(10);
    onFileUndated(3, "2026-02-20");
    expect(held()).toBe(5);
    buy("2026-02-04", 1);
    expect(settlePositionOpening(stock)).toMatchObject({ basis: "none", closed_at: null });
    expect(held()).toBe(12);
  });

  it("is in the broker's condition from the start, and out of it once its day is entered or it is removed", () => {
    db.prepare(`INSERT INTO account_roles (account_id, role, param) VALUES (?, 'broker_cash', 'vitestbroker|clp')`).run(cashA);
    const body = () => db.prepare(`SELECT body FROM app_messages WHERE condition_key = 'position-opening:vitestbroker' AND resolved_at IS NULL`).pluck().get() as string | undefined;
    try {
      buy("2026-02-04", 2);
      buy("2026-02-05", 1, cashB);
      onFileUndated(3, "2026-02-20");
      expect(positionOpeningHolding(stock)).toMatchObject({ basis: "manual", closed_by: "manual" });
      reportPositionOpeningsOfAccount(stock);
      expect(body()).toMatch(/3 shares entered by hand have no purchase day: they are counted from the first document's day/);
      expect(body()).not.toMatch(/dividends or sold shares|earlier dividend/);
      removePositionOpeningByHand(stock);
      expect(positionOpeningHolding(stock)).toBeNull();
      reportPositionOpeningsOfAccount(stock);
      expect(body()).toBeUndefined();

      onFileUndated(3, "2026-02-20");
      split(10);
      reportPositionOpeningsOfTicker(TICKER);
      expect(body()).toMatch(/3 shares entered by hand have no purchase day.*2026-02-12/);
      supply(3, "2026-02-01");
      reportPositionOpeningsOfTicker(TICKER);
      expect(body()).toBeUndefined();
    } finally {
      db.prepare(`DELETE FROM app_messages WHERE condition_key = 'position-opening:vitestbroker'`).run();
      db.prepare(`DELETE FROM account_roles WHERE account_id = ?`).run(cashA);
    }
  });

  it("is refused before a split row with no recorded split, which would not multiply it", () => {
    buy("2026-02-04", 2);
    insertMovement({ accountId: stock, amount: 0, currency: "clp", occurredOn: "2026-02-06", unitsDelta: 2, flowKind: "stock_split", evidence: APP_EVIDENCE });
    expect(() => supply(3, "2026-02-01")).toThrow(/no recorded split/);
  });
});

describe("shares implied across a large split", () => {
  it("cover the sales that prove them within the lots' tolerance", () => {
    sell("2026-02-02", 1);
    split(50);
    sell("2026-02-20", 7.000000024);
    settlePositionOpening(stock, cashA);
    expect(held()).toBeCloseTo(0, 9);
    expect(realizeTaxLots(loadEquityTaxLotEvents(stock).events, "fifo").openLots).toEqual([]);
  });
});

describe("a split notice the ledger stops agreeing with", () => {
  it("is a condition while it lasts, and only for the broker that stated it", () => {
    buy("2026-02-10", 2);
    split(10);
    db.prepare(`INSERT INTO equity_split_notices (account_id, cash_account_id, ex_date, units_before, units_after, message_id) VALUES (?, ?, ?, 2, 20, 'vitest')`).run(stock, cashA, EX);
    const open = () => {
      reportSplitNoticeDifferences();
      return hasOpenAppMessage(splitNoticeConditionKey(stock, EX));
    };
    buy("2026-02-02", 5, cashB);
    expect(open()).toBe(false);
    const late = buy("2026-02-02", 2, cashA);
    expect(open()).toBe(true);
    expect(db.prepare(`SELECT units_before, units_after FROM equity_split_notices WHERE account_id = ?`).get(stock)).toEqual({ units_before: 2, units_after: 20 });
    deleteMovements([late]);
    expect(open()).toBe(false);
  });
});
