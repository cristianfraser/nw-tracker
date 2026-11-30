import { chileCalendarTodayYmd } from "./chileDate.js";
import { describe, expect, it } from "vitest";
import { clearAggregationCache } from "./cacheRegistry.js";
import { db } from "./db.js";
import { createTempCardMaster, deleteTempCardMaster } from "./test/tempCardMaster.js";
import {
  latestCreditCardDisplayedBalance,
  latestValuationRowOnOrBefore,
  latestValuationRowOnOrBeforeChileToday,
} from "./valuationLatest.js";

describe("valuationLatest", () => {
  it("returns the latest valuation on or before the as-of date", () => {
    const leaf = db
      .prepare(`SELECT id FROM asset_groups WHERE slug LIKE 'brokerage_acciones__%' LIMIT 1`)
      .get() as { id: number };
    const importKey = "vitest:valuation-latest|on-or-before";
    const accountId = Number(
      db
        .prepare(`INSERT INTO accounts (asset_group_id, name, notes, import_key) VALUES (?, ?, ?, ?)`)
        .run(leaf.id, "Vitest · valuation latest", importKey, importKey).lastInsertRowid
    );
    try {
      const val = db.prepare(
        `INSERT INTO valuations (account_id, as_of_date, value, currency) VALUES (?, ?, ?, 'clp')`
      );
      val.run(accountId, "2015-01-31", 100_000);
      val.run(accountId, "2015-02-28", 200_000);
      val.run(accountId, "2015-03-31", 300_000);

      expect(latestValuationRowOnOrBefore(accountId, "2015-02-28")).toEqual({
        as_of_date: "2015-02-28",
        value_clp: 200_000,
      });
      // Between two rows: the earlier one, never the later.
      expect(latestValuationRowOnOrBefore(accountId, "2015-03-30")).toEqual({
        as_of_date: "2015-02-28",
        value_clp: 200_000,
      });
      expect(latestValuationRowOnOrBefore(accountId, "2099-01-01")).toEqual({
        as_of_date: "2015-03-31",
        value_clp: 300_000,
      });
      expect(latestValuationRowOnOrBefore(accountId, "2015-01-30")).toBeUndefined();
    } finally {
      db.prepare(`DELETE FROM valuations WHERE account_id = ?`).run(accountId);
      db.prepare(`DELETE FROM accounts WHERE id = ?`).run(accountId);
    }
  });

  it("Chile-today lookup never returns a future-dated row when an on-or-before row exists", () => {
    // A card carries the current month-end anchor, dated after today (except on the month-end
    // itself): a row tomorrow beside one yesterday, on a synthetic account, whatever today is.
    const today = chileCalendarTodayYmd();
    const shift = (days: number) =>
      new Date(Date.parse(`${today}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
    const leaf = db
      .prepare(`SELECT id FROM asset_groups WHERE slug LIKE 'brokerage_acciones__%' LIMIT 1`)
      .get() as { id: number };
    const importKey = "vitest:valuation-latest|chile-today";
    const accountId = Number(
      db
        .prepare(`INSERT INTO accounts (asset_group_id, name, notes, import_key) VALUES (?, ?, ?, ?)`)
        .run(leaf.id, "Vitest · valuation latest today", importKey, importKey).lastInsertRowid
    );
    try {
      const val = db.prepare(
        `INSERT INTO valuations (account_id, as_of_date, value, currency) VALUES (?, ?, ?, 'clp')`
      );
      val.run(accountId, shift(-1), 100_000);
      val.run(accountId, shift(1), 200_000);

      expect(latestValuationRowOnOrBeforeChileToday(accountId)).toEqual({
        as_of_date: shift(-1),
        value_clp: 100_000,
      });
    } finally {
      db.prepare(`DELETE FROM valuations WHERE account_id = ?`).run(accountId);
      db.prepare(`DELETE FROM accounts WHERE id = ?`).run(accountId);
    }
  });

  it("a plan-less card with per-currency anchors reads its walk today, else its stored row", () => {
    const today = chileCalendarTodayYmd();
    const shift = (days: number) =>
      new Date(Date.parse(`${today}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
    const card = createTempCardMaster({ issuer: "santander", last4: "7301", key: "vitest-valuation-latest-anchors" });
    try {
      const anchor = db.prepare(`INSERT INTO cc_owed_anchors (account_id, as_of_date, currency, amount) VALUES (?, ?, 'clp', ?)`);
      const val = db.prepare(`INSERT INTO valuations (account_id, as_of_date, value, currency) VALUES (?, ?, ?, 'clp')`);
      // (a) An anchor before today: today is that anchor walked forward (no evidence since).
      anchor.run(card, shift(-5), 150_000);
      val.run(card, shift(-5), 150_000);
      val.run(card, today, 777_777);
      clearAggregationCache();
      expect(latestCreditCardDisplayedBalance(card, today)).toEqual({ value_clp: 150_000, as_of_date: today });

      // (b) Its only anchor is today's (a first close today): no walk, so the stored row — never
      // the live billing total.
      db.prepare(`DELETE FROM cc_owed_anchors WHERE account_id = ?`).run(card);
      db.prepare(`DELETE FROM valuations WHERE account_id = ? AND as_of_date < ?`).run(card, today);
      anchor.run(card, today, 777_777);
      clearAggregationCache();
      expect(latestCreditCardDisplayedBalance(card, today)).toEqual({ value_clp: 777_777, as_of_date: today });
    } finally {
      deleteTempCardMaster(card);
      clearAggregationCache();
    }
  });
});
