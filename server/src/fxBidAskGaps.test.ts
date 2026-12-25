import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db } from "./db.js";
import { dbWriteCount } from "./dbWriteCounter.js";
import { fxBidAskRowOnDate } from "./fxBidAsk.js";
import { listFxBidAskGaps, storeInferredBidAskOfPaymentDays } from "./fxBidAskGaps.js";
import { snapshotTables } from "./test/snapshotTables.js";

/** A payment day with no buy and sell on file: the sync stores the inferred pair, the page only reads. */
const CATEGORY = "vitest-fx-gaps";
const DAY = "2098-03-04";
const AHEAD = "2098-03-06";
const restoreTables = snapshotTables(["fx_daily", "fx_daily_bid_ask"]);

function clean(): void {
  db.prepare(`DELETE FROM expense_entries WHERE category = ?`).run(CATEGORY);
}

beforeAll(() => {
  clean();
  for (const day of [DAY, AHEAD]) {
    db.prepare(`INSERT INTO expense_entries (amount_minor, currency, spent_on, category) VALUES (90000, 'clp', ?, ?)`).run(day, CATEGORY);
  }
  db.prepare(`DELETE FROM fx_daily WHERE date > '2098-01-01'`).run();
  db.prepare(`INSERT INTO fx_daily (date, clp_per_usd) VALUES (?, 900)`).run(DAY);
});
afterAll(() => {
  clean();
  restoreTables();
});

describe("bid/ask of the payment days", () => {
  it("lists a day with no row without writing it; the sync's step stores the days the mids reach", () => {
    const writes = dbWriteCount();
    expect(listFxBidAskGaps().find((g) => g.date === DAY)).toMatchObject({ source: null, buy_clp_per_usd: null, suggested_buy: 902 });
    expect(dbWriteCount()).toBe(writes);

    expect(storeInferredBidAskOfPaymentDays()).toBeGreaterThan(0);
    expect(fxBidAskRowOnDate(DAY)).toMatchObject({ source: "mid_spread_inferred", buy_clp_per_usd: 902, sell_clp_per_usd: 898 });
    expect(fxBidAskRowOnDate(AHEAD)).toBeNull();
    expect(storeInferredBidAskOfPaymentDays()).toBe(0);
  });
});
