import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rolledBack } from "./ingestReceiver.js";
import type { BrokerNotification } from "nw-tracker-contracts";
import { applyBrokerNotifications, settleBrokerCashOpenings } from "./brokerNotificationsApply.js";
import { wholeSplitRatio } from "./brokerSplitNotifications.js";
import { hasOpenAppMessage } from "./appMessages.js";
import { db } from "./db.js";
import { listEquitySplits } from "./equitySplits.js";
import { splitNoticeConditionKey } from "./splitNoticeCondition.js";

const TICKER = "VTSPLITM";

function notice(units: string, unitsAfter: string, at = "2025-04-08T05:35:00.000Z"): BrokerNotification {
  return {
    message_id: `<vitest-split-${units}-${unitsAfter}-${at}@test>`,
    occurred_at: at,
    subject: `${TICKER} tuvo una división de acciones, y varió tu cantidad de Stocks`,
    kind: "stock_split",
    ticker: TICKER,
    fund_name: null,
    goal_name: null,
    amount: null,
    gross_amount: null,
    currency: null,
    units,
    price: null,
    clp_amount: null,
    paid_to: null,
    units_after: unitsAfter,
  };
}

describe("wholeSplitRatio", () => {
  it("reads N:1 and 1:N, and nothing else", () => {
    expect(wholeSplitRatio(12.34567891, 37.03703673)).toEqual({ numerator: 3, denominator: 1 });
    expect(wholeSplitRatio(10, 2)).toEqual({ numerator: 1, denominator: 5 });
    expect(wholeSplitRatio(10, 15)).toBeNull();
  });
});

describe("Racional split notices", () => {
  let usd: { id: number; cleanup: () => void };
  let stock: number;

  beforeEach(() => {
    const group = db.prepare(`SELECT id FROM asset_groups WHERE slug LIKE 'brokerage_acciones__%' LIMIT 1`).get() as { id: number };
    const existing = db.prepare(`SELECT id FROM accounts WHERE import_key = 'import:panel|kind=usd|key=usd'`).get() as
      | { id: number }
      | undefined;
    if (existing) usd = { id: existing.id, cleanup: () => {} };
    else {
      const id = Number(
        db
          .prepare(
            `INSERT INTO accounts (asset_group_id, name, import_key) VALUES (?, 'vitest Racional USD', 'import:panel|kind=usd|key=usd')`
          )
          .run(group.id).lastInsertRowid
      );
      usd = { id, cleanup: () => db.prepare(`DELETE FROM accounts WHERE id = ?`).run(id) };
    }
    stock = Number(
      db
        .prepare(`INSERT INTO accounts (asset_group_id, name, equity_ticker) VALUES (?, 'vitest split notice', ?)`)
        .run(group.id, TICKER).lastInsertRowid
    );
    db.prepare(
      `INSERT INTO movements (from_account_id, to_account_id, amount_minor, currency, occurred_on, flow_kind, units_delta)
       VALUES (?, ?, 60000, 'usd', '2025-04-01', 'stock_buy', 2)`
    ).run(usd.id, stock);
    db.prepare(`INSERT INTO equity_daily (ticker, trade_date, close, currency) VALUES (?, '2025-04-07', 300, 'usd')`).run(TICKER);
  });

  afterEach(() => {
    db.prepare(`DELETE FROM movements WHERE account_id = ? OR from_account_id = ? OR to_account_id = ?`).run(stock, stock, stock);
    db.prepare(`DELETE FROM accounts WHERE id = ?`).run(stock);
    db.prepare(`DELETE FROM equity_daily WHERE ticker = ?`).run(TICKER);
    db.prepare(`DELETE FROM equity_splits WHERE ticker = ?`).run(TICKER);
    usd.cleanup();
    // The sends above left a recorded opening balance and its condition on the broker's cash: gone with the rows that caused it.
    settleBrokerCashOpenings("racional");
  });

  const apply = (n: BrokerNotification, write = true) => {
    const send = () => applyBrokerNotifications({ broker: "racional", notifications: [n] }).planned;
    return write ? send() : rolledBack(send);
  };

  it("records the split the notice states, on the day it was mailed, and is a duplicate after", () => {
    expect(apply(notice("2", "6"), false)).toMatchObject([{ kind: "stock_split", state: "split_recorded" }]);
    expect(listEquitySplits(TICKER)).toEqual([]);
    expect(apply(notice("2", "6"))).toMatchObject([{ state: "split_recorded" }]);
    expect(listEquitySplits(TICKER)).toMatchObject([{ ex_date: "2025-04-08", numerator: 3, denominator: 1, source: "broker" }]);
    expect(
      db.prepare(`SELECT units_delta FROM movements WHERE account_id = ? AND flow_kind = 'stock_split'`).get(stock)
    ).toEqual({ units_delta: 4 });
    expect(db.prepare(`SELECT close FROM equity_daily WHERE ticker = ?`).get(TICKER)).toEqual({ close: 100 });
    expect(db.prepare(`SELECT cash_account_id, ex_date, units_before, units_after FROM equity_split_notices WHERE account_id = ?`).get(stock)).toEqual({
      cash_account_id: usd.id, ex_date: "2025-04-08", units_before: 2, units_after: 6,
    });
    // The same split from another source a day later is the one already recorded.
    expect(apply(notice("2", "6", "2025-04-09T12:00:00.000Z"))).toMatchObject([{ state: "duplicate" }]);
  });

  it("sent again after the ledger moved is the condition, not a failed step", () => {
    apply(notice("2", "6"));
    db.prepare(
      `INSERT INTO movements (from_account_id, to_account_id, amount_minor, currency, occurred_on, flow_kind, units_delta)
       VALUES (?, ?, 60000, 'usd', '2025-04-02', 'stock_buy', 1)`
    ).run(usd.id, stock);
    const key = splitNoticeConditionKey(stock, "2025-04-08");
    try {
      expect(apply(notice("2", "6"))).toMatchObject([{ state: "duplicate", detail: expect.stringContaining("the ledger holds 3 shares") }]);
      expect(hasOpenAppMessage(key)).toBe(true);
      // Another count than the one on file is no repeat of it.
      expect(apply(notice("4", "12"))).toMatchObject([{ state: "conflict" }]);
    } finally {
      db.prepare(`DELETE FROM app_messages WHERE condition_key = ?`).run(key);
    }
  });

  it("records nothing when the notice's count is not what the ledger holds at the broker", () => {
    expect(apply(notice("1.5", "4.5"))).toMatchObject([{ state: "conflict" }]);
    expect(listEquitySplits(TICKER)).toEqual([]);
  });

  it("waits a week for the earlier purchase a notice counts, books once it arrives, and is a conflict after", () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2025-04-09T15:00:00.000Z") });
    try {
      const early = notice("2.5", "7.5");
      expect(apply(early)).toMatchObject([{ state: "manual", code: "position_history_missing" }]);
      vi.setSystemTime(new Date("2025-04-16T15:00:00.000Z"));
      expect(apply(early)).toMatchObject([{ state: "manual", code: "position_history_missing" }]);
      vi.setSystemTime(new Date("2025-04-17T15:00:00.000Z"));
      expect(apply(early)).toMatchObject([{ state: "conflict" }]);
      expect(listEquitySplits(TICKER)).toEqual([]);
      db.prepare(
        `INSERT INTO movements (from_account_id, to_account_id, amount_minor, currency, occurred_on, flow_kind, units_delta)
         VALUES (?, ?, 15000, 'usd', '2025-04-02', 'stock_buy', 0.5)`
      ).run(usd.id, stock);
      expect(apply(early)).toMatchObject([{ state: "split_recorded" }]);
      expect(db.prepare(`SELECT COUNT(*) FROM equity_split_notices_waiting`).pluck().get()).toBe(0);
    } finally {
      vi.useRealTimers();
      db.prepare(`DELETE FROM equity_split_notices_waiting`).run();
    }
  });
});
