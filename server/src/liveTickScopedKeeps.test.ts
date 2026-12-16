import { describe, expect, it } from "vitest";
import { chileCalendarAddDays, chileCalendarTodayYmd } from "./chileDate.js";
import { db } from "./db.js";
import { placeAccount } from "./accountPlacement.js";
import { COIN_IMPORT_KEY, installLiveTickCleanup, tickParity } from "./test/liveTickParity.js";

/**
 * A scoped live-quote tick keeps what read no moved price: a ticker nothing reads, a coin alone.
 * Shared cases and cleanup: `test/liveTickParity.ts`.
 */
installLiveTickCleanup();

describe("live-quote tick: incremental rebuild == full rebuild", () => {
  // The synthetic DB holds no stock or coin, so a moved ticker is one nothing reads: a scoped
  // tick keeps everything (a coin moving at night in the real data; the unit tests in
  // cacheDependencies.test.ts cover an entry that does read the ticker).
  it("a tick of a price nothing reads keeps every cached payload", async () => {
    const { differing, keptKeys } = await tickParity(1, 1, { scoped: true, extraMovedTickers: ["ZZZ-USD"] });
    expect(differing).toEqual([]);
    expect(keptKeys.some((k) => k.startsWith("group.consolidated_monthly|liabilities|"))).toBe(true);
    expect(keptKeys.some((k) => k.startsWith("dashboard.page_bundle|"))).toBe(true);
    // The Pasivos reference sources («Disponible») are cached parts of their own.
    expect(keptKeys.some((k) => k.startsWith("dashboard.page_bundle|group|reference_source_totals|"))).toBe(true);
  }, 300_000);

  // Only a coin moves (crypto at night, a weekend): the synthetic DB gets a Bitcoin account in the
  // crypto bucket, so the daily series, valuation series, monthly rows and bundles that read it
  // rebuild today's part on top of everything kept, and must equal an empty-cache rebuild.
  it("a scoped coin-only tick serves the same payloads as a full rebuild", async () => {
    const groupId = (
      db.prepare(`SELECT id FROM asset_groups WHERE slug = 'brokerage_crypto__bitcoin'`).get() as { id: number }
    ).id;
    const btcId = Number(
      db
        .prepare(
          `INSERT INTO accounts (asset_group_id, name, notes, equity_ticker, import_key)
           VALUES (?, 'Test Bitcoin', 'vitest:live-tick', 'BTC-USD', ?)`
        )
        .run(groupId, COIN_IMPORT_KEY).lastInsertRowid
    );
    placeAccount(btcId);
    expect(
      db.prepare(`SELECT 1 FROM portfolio_group_items WHERE account_id = ?`).get(btcId)
    ).toBeDefined();
    const today = chileCalendarTodayYmd();
    db.prepare(`DELETE FROM equity_daily WHERE ticker = 'BTC-USD'`).run();
    const insClose = db.prepare(
      `INSERT INTO equity_daily (ticker, trade_date, close, currency) VALUES ('BTC-USD', ?, ?, 'usd')`
    );
    for (let d = chileCalendarAddDays(today, -800), i = 0; d < today; d = chileCalendarAddDays(d, 1), i++) {
      insClose.run(d, 40_000 + 25 * i);
    }
    db.prepare(
      `INSERT INTO movements (account_id, amount_minor, currency, occurred_on, note, units_delta)
       VALUES (?, 3000000, 'clp', ?, 'Compra BTC|vitest', 0.05)`
    ).run(btcId, chileCalendarAddDays(today, -500));

    const { differing, moved, keptKeys } = await tickParity((t) => (t.toUpperCase() === "BTC-USD" ? 1.05 : 1), 1, {
      scoped: true,
    });
    expect(differing).toEqual([]);
    expect(moved).toBe(true);
    // What reads no coin stays: the card ledgers, the past parts, a source without the coin.
    expect(keptKeys).toContain("hist.daily_series_past");
    expect(keptKeys.some((k) => k.startsWith("cc.ledger|"))).toBe(true);
    expect(keptKeys).toContain("hist.valuation_chart_past_value");
  }, 300_000);
});
