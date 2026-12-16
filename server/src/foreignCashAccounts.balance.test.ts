import { foreignCashBalanceAt } from "./foreignCashAccounts.js";
import { describe, expect, it } from "vitest";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { db } from "./db.js";
import { buildDashboardAccountRows } from "./dashboardAccounts.js";

/**
 * Synthetic USD-cash fixture (kind slug `usd`): conversions credit the account, equity
 * buys funded from it debit it via transfer legs — each counted once, so a fully spent
 * account nets to zero. Earlier versions pinned zero-balances of the real account at
 * fixed dates and rotted whenever real rows (e.g. a backdated dividend) landed.
 */
describe("USD cash account balance (synthetic)", () => {
  it("credits compra, debits stock_buy transfer legs, nets to zero when fully spent", async () => {
    const leaf = db
      .prepare(`SELECT id, slug FROM asset_groups WHERE slug LIKE '%__usd' LIMIT 1`)
      .get() as { id: number; slug: string } | undefined;
    const equityLeaf = db
      .prepare(`SELECT id FROM asset_groups WHERE slug LIKE 'brokerage_acciones__%' LIMIT 1`)
      .get() as { id: number } | undefined;
    if (!leaf || !equityLeaf) return;

    const usdId = Number(
      db
        .prepare(
          `INSERT INTO accounts (asset_group_id, name, notes)
           VALUES (?, 'Vitest · USD cash fixture', 'import:panel|kind=usd|key=vitest-usd-cash')`
        )
        .run(leaf.id).lastInsertRowid
    );
    const eqId = Number(
      db
        .prepare(
          `INSERT INTO accounts (asset_group_id, name, notes, equity_ticker)
           VALUES (?, 'Vitest · USD buy target', 'import:panel|ticker=VUSD|key=vitest-usd-eq', 'VUSD')`
        )
        .run(equityLeaf.id).lastInsertRowid
    );
    const movIds: number[] = [];
    const ins = db.prepare(
      `INSERT INTO movements (account_id, from_account_id, to_account_id, amount_minor, currency, occurred_on, note, flow_kind, units_delta)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    // Two conversions into USD cash (single-leg compra rows on the account). The legacy
    // fixture also carried the CLP-spent leg (amount_clp 900_000 / 450_000); the CHECK
    // forbids a counter pair on single-leg rows and the assertions only read the USD leg.
    movIds.push(Number(ins.run(usdId, null, null, 100_000, "usd", "2026-02-10", "vitest-compra-1", "fx_exchange", null).lastInsertRowid));
    movIds.push(Number(ins.run(usdId, null, null, 50_000, "usd", "2026-03-05", "vitest-compra-2", "fx_exchange", null).lastInsertRowid));
    // Buys funded from USD cash: transfer legs usd -> equity (legacy amount_clp was 0).
    movIds.push(Number(ins.run(null, usdId, eqId, 90_000, "usd", "2026-03-10", "vitest-buy-1", "stock_buy", 5).lastInsertRowid));
    movIds.push(Number(ins.run(null, usdId, eqId, 60_000, "usd", "2026-04-02", "vitest-buy-2", "stock_buy", 3).lastInsertRowid));

    try {
      // Running balance: +1000, +500, −900, −600.
      expect(foreignCashBalanceAt(usdId, "2026-02-28")).toBeCloseTo(1_000, 6);
      expect(foreignCashBalanceAt(usdId, "2026-03-09")).toBeCloseTo(1_500, 6);
      expect(foreignCashBalanceAt(usdId, "2026-03-31")).toBeCloseTo(600, 6);
      expect(foreignCashBalanceAt(usdId, "2026-04-30")).toBeCloseTo(0, 6);

      // Dashboard rows agree with the balance function and keep the identity.
      const today = chileCalendarTodayYmd();
      const dashUsd = await buildDashboardAccountRows("usd");
      const row = dashUsd.find((r) => r.account_id === usdId);
      expect(row).toBeDefined();
      if (row?.current_value != null) {
        expect(row.current_value).toBeCloseTo(foreignCashBalanceAt(usdId, today), 2);
      }
      if (row?.current_value != null && row.deposits != null && row.delta_total != null) {
        expect(row.delta_total).toBeCloseTo(row.current_value - row.deposits, 2);
      }
    } finally {
      for (const id of movIds) db.prepare(`DELETE FROM movements WHERE id = ?`).run(id);
      db.prepare(`DELETE FROM accounts WHERE id IN (?, ?)`).run(usdId, eqId);
    }
  });
});
