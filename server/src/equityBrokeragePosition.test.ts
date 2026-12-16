import { describe, expect, it } from "vitest";
import { db } from "./db.js";
import { getAccountPositionMeta } from "./accountPosition.js";
import { equityTickerForAccount } from "./brokerageEquityMtm.js";

describe("equity brokerage position meta", () => {
  it("returns ticker and units for panel accounts from accounts.equity_ticker", () => {
    // Synthetic fixture: tests must not pick live rows (a sold-out real position made the
    // old first-match picker rot). Panel account + buy movement + EOD price, cleaned up.
    const leaf = db
      .prepare(`SELECT id, slug FROM asset_groups WHERE slug LIKE 'brokerage_acciones__%' LIMIT 1`)
      .get() as { id: number; slug: string } | undefined;
    if (!leaf) return;

    const ticker = "VTEST";
    const accountId = Number(
      db
        .prepare(
          `INSERT INTO accounts (asset_group_id, name, notes, equity_ticker)
           VALUES (?, 'Vitest · panel equity fixture', 'import:panel|ticker=VTEST|key=vitest-equity', ?)`
        )
        .run(leaf.id, ticker).lastInsertRowid
    );
    const movId = Number(
      db
        .prepare(
          // Legacy fixture carried both legs (amount_clp 1.000.000 + amount_usd 1050) on a
          // single-leg row — the new CHECK forbids that pair, and no assertion reads the
          // amounts, so only the USD leg (the primary one for a USD-quoted buy) is kept.
          `INSERT INTO movements (account_id, amount_minor, currency, occurred_on, note, flow_kind, units_delta)
           VALUES (?, 105000, 'usd', '2026-01-15', 'vitest-equity-buy', 'stock_buy', 10)`
        )
        .run(accountId).lastInsertRowid
    );
    db.prepare(
      `INSERT OR IGNORE INTO equity_daily (ticker, trade_date, close, currency) VALUES (?, '2026-01-30', 120, 'usd')`
    ).run(ticker);

    try {
      expect(equityTickerForAccount(accountId)).toBe(ticker);

      const meta = getAccountPositionMeta(accountId);

      expect(meta).not.toBeNull();
      expect(meta!.ticker).toBe(ticker);
      expect(meta!.units).not.toBeNull();
      expect(meta!.units!).toBeCloseTo(10, 9);
      expect(meta!.mark_unit_price_clp).not.toBeNull();
    } finally {
      db.prepare(`DELETE FROM equity_daily WHERE ticker = ?`).run(ticker);
      db.prepare(`DELETE FROM movements WHERE id = ?`).run(movId);
      db.prepare(`DELETE FROM accounts WHERE id = ?`).run(accountId);
    }
  });
});
