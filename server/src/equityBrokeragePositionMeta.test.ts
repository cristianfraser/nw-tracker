import { afterEach, describe, expect, it, vi } from "vitest";
import { db } from "./db.js";
import { equityBrokeragePositionMeta } from "./accountPosition.js";
import { LIVE_FX_SYMBOL } from "./liveMarketQuotesConfig.js";
import { clearLiveMarketQuotesForTest, insertLiveMarketQuote } from "./liveMarketQuotesDb.js";
import { deleteMovements, insertMovement } from "./movementWrites.js";
import { APP_EVIDENCE } from "./flows/movementEvidence.js";

afterEach(() => {
  clearLiveMarketQuotesForTest();
});

/** Values convert at the sell rate: the stored mid less the inferred half spread (`rates.ts`). */
const SELL = (mid: number): number => mid - 2;

/** A synthetic US-quoted holding (`VITEST_PM_USD`, declared in `instrumentFixtures.ts`): its account and buy. */
const TICKER = "VITEST_PM_USD";
const UNITS = 10;

function createHolding(boughtOn: string): { accountId: number; movementId: number } {
  const leaf = db
    .prepare(`SELECT id FROM asset_groups WHERE slug LIKE 'brokerage_acciones__%' LIMIT 1`)
    .get() as { id: number } | undefined;
  if (!leaf) throw new Error("no brokerage_acciones leaf asset group");
  const accountId = Number(
    db
      .prepare(
        `INSERT INTO accounts (asset_group_id, name, notes, equity_ticker)
         VALUES (?, 'Vitest · usd equity hold fixture', 'import:panel|ticker=VITEST_PM_USD|key=vitest-pm-usd', ?)`
      )
      .run(leaf.id, TICKER).lastInsertRowid
  );
  const movementId = insertMovement({
    accountId,
    amount: 5000,
    currency: "usd",
    occurredOn: boughtOn,
    note: "vitest-pm-usd-buy",
    flowKind: "stock_buy",
    unitsDelta: UNITS,
    evidence: APP_EVIDENCE,
  });
  return { accountId, movementId };
}

function deleteHolding(h: { accountId: number; movementId: number } | null): void {
  if (!h) return;
  deleteMovements([h.movementId]);
  db.prepare(`DELETE FROM accounts WHERE id = ?`).run(h.accountId);
}

describe("equityBrokeragePositionMeta", () => {
  it("uses live_market_quotes for Chile today during NYSE session", () => {
    const holding = createHolding("2026-05-01");

    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-19T15:00:00.000Z"));
    try {
      const fetchedAt = new Date().toISOString();
      insertLiveMarketQuote({
        symbol: TICKER,
        kind: "equity",
        currency: "usd",
        value: 600,
        session_ymd: "2026-05-19",
        previous_value: 590,
        fetched_at: fetchedAt,
      });
      insertLiveMarketQuote({
        symbol: LIVE_FX_SYMBOL,
        kind: "fx",
        currency: null,
        value: 900,
        session_ymd: "2026-05-19",
        previous_value: 895,
        fetched_at: fetchedAt,
      });

      const meta = equityBrokeragePositionMeta(holding.accountId, TICKER, "2026-05-19", new Date("2026-05-19T15:00:00.000Z"));
      expect(meta?.units).toBeCloseTo(UNITS, 9);
      expect(meta?.mark_as_of).toBe("2026-05-19");
      expect(meta!.mark_unit_price_clp).toBeCloseTo(600 * SELL(900), 4);
      expect(meta!.mark_value_clp).toBeCloseTo(UNITS * 600 * SELL(900), 2);
    } finally {
      vi.useRealTimers();
      deleteHolding(holding);
    }
  });
});

/**
 * Synthetic USD-quoted holding on far-future dates (no collision with seeded history):
 * 2099-01-06 (Tue) bar 500, a session print of 510 on 2099-01-07 (Wed), 10 shares.
 */
describe("equityBrokeragePositionMeta after the close (hold + fx frame)", () => {
  const TODAY = "2099-01-07";
  let holding: { accountId: number; movementId: number } | null = null;
  let accountId: number | null = null;

  function seedFixture(): void {
    holding = createHolding("2099-01-02");
    accountId = holding.accountId;
    db.prepare(
      `INSERT OR REPLACE INTO equity_daily (ticker, trade_date, close, currency) VALUES (?, '2099-01-06', 500, 'usd')`
    ).run(TICKER);
    db.prepare(`INSERT INTO fx_daily (date, clp_per_usd) VALUES ('2099-01-06', 900)`).run();
    insertLiveMarketQuote({
      symbol: TICKER,
      kind: "equity",
      currency: "usd",
      value: 510,
      session_ymd: TODAY,
      previous_value: 500,
      fetched_at: "2099-01-07T21:05:00.000Z", // 25 min before the read: stale for the live gate, fine for the hold
    });
    insertLiveMarketQuote({
      symbol: LIVE_FX_SYMBOL,
      kind: "fx",
      currency: null,
      value: 950,
      session_ymd: TODAY,
      previous_value: 900,
      fetched_at: "2099-01-07T21:29:00.000Z",
    });
  }

  afterEach(() => {
    vi.useRealTimers();
    db.prepare(`DELETE FROM equity_daily WHERE ticker = ?`).run(TICKER);
    db.prepare(`DELETE FROM fx_daily WHERE date >= '2099-01-01'`).run();
    deleteHolding(holding);
    holding = null;
    accountId = null;
  });

  it("holds the session's last print at the live fx between the NYSE close and the fx day end", () => {
    seedFixture();
    // 16:30 New York (EST): NYSE closed, fx day open until 17:05; Chile 18:30 the same date.
    const now = new Date("2099-01-07T21:30:00.000Z");
    vi.useFakeTimers();
    vi.setSystemTime(now);

    const meta = equityBrokeragePositionMeta(accountId!, TICKER, TODAY, now);
    expect(meta?.units).toBeCloseTo(UNITS, 9);
    expect(meta?.mark_as_of).toBe(TODAY);
    expect(meta?.mark_unit_price_clp).toBeCloseTo(510 * SELL(950), 4);
    expect(meta?.mark_value_clp).toBeCloseTo(UNITS * 510 * SELL(950), 2);
  });

  it("prices today's bar at the live fx while the fx day is open, the stored close after", () => {
    seedFixture();
    db.prepare(
      `INSERT OR REPLACE INTO equity_daily (ticker, trade_date, close, currency) VALUES (?, ?, 512, 'usd')`
    ).run(TICKER, TODAY);

    const fxDayOpen = new Date("2099-01-07T21:30:00.000Z");
    vi.useFakeTimers();
    vi.setSystemTime(fxDayOpen);
    const open = equityBrokeragePositionMeta(accountId!, TICKER, TODAY, fxDayOpen);
    expect(open?.mark_as_of).toBe(TODAY);
    // Not 512 × 900 (Tuesday's stored close): the bar landed while the fx day was still open.
    expect(open?.mark_value_clp).toBeCloseTo(UNITS * 512 * SELL(950), 2);

    // 17:30 New York: the fx day has ended and its close is stored.
    db.prepare(`INSERT INTO fx_daily (date, clp_per_usd) VALUES (?, 940)`).run(TODAY);
    const fxDayClosed = new Date("2099-01-07T22:30:00.000Z");
    vi.setSystemTime(fxDayClosed);
    const closed = equityBrokeragePositionMeta(accountId!, TICKER, TODAY, fxDayClosed);
    expect(closed?.mark_value_clp).toBeCloseTo(UNITS * 512 * SELL(940), 2);
  });
});
