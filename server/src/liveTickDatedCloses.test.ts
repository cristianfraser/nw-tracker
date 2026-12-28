import { describe, expect, it } from "vitest";
import { insertMovement } from "./movementWrites.js";
import { chileCalendarAddDays } from "./chileDate.js";
import { db } from "./db.js";
import { TRIM_NOTE, changeParity, installLiveTickCleanup } from "./test/liveTickParity.js";
import { APP_EVIDENCE } from "./flows/movementEvidence.js";

/**
 * A dated change (a restated close, a late movement) trims the history tier from its date; the
 * rebuild on what is kept serves what a rebuild from an empty cache serves.
 * Shared cases and cleanup: `test/liveTickParity.ts`.
 */
installLiveTickCleanup();

describe("a dated change: rebuild on the trimmed history == full rebuild", () => {
  const heldTicker = () =>
    (
      db
        .prepare(
          `SELECT a.equity_ticker AS t FROM accounts a JOIN movements m ON m.to_account_id = a.id OR m.account_id = a.id
           WHERE a.equity_ticker IS NOT NULL AND m.units_delta IS NOT NULL GROUP BY a.id ORDER BY COUNT(*) DESC LIMIT 1`
        )
        .get() as { t: string }
    ).t;

  it("a restated close of yesterday", async () => {
    const { differing, keptHistoryEntries } = await changeParity((today) => {
      const row = db
        .prepare(`SELECT trade_date FROM equity_daily WHERE ticker = ? AND trade_date < ? ORDER BY trade_date DESC LIMIT 1`)
        .get(heldTicker(), today) as { trade_date: string };
      db.prepare(`UPDATE equity_daily SET close = close * 1.02 WHERE ticker = ? AND trade_date = ?`).run(heldTicker(), row.trade_date);
    });
    expect(differing).toEqual([]);
    // The days before the change stayed (the point of trimming: otherwise this is a full rebuild).
    expect(keptHistoryEntries).toBeGreaterThan(1000);
  }, 300_000);

  it("a close restated 40 days back", async () => {
    const { differing } = await changeParity((today) => {
      const row = db
        .prepare(`SELECT trade_date FROM equity_daily WHERE ticker = ? AND trade_date <= ? ORDER BY trade_date DESC LIMIT 1`)
        .get(heldTicker(), chileCalendarAddDays(today, -40)) as { trade_date: string };
      db.prepare(`UPDATE equity_daily SET close = close * 0.97 WHERE ticker = ? AND trade_date = ?`).run(heldTicker(), row.trade_date);
    });
    expect(differing).toEqual([]);
  }, 300_000);

  // The last close of a closed month (whatever today's date): the month-end every monthly row reads.
  it("a restated close of the last month-end", async () => {
    const { differing } = await changeParity((today) => {
      const lastMonthEnd = chileCalendarAddDays(`${today.slice(0, 8)}01`, -1);
      const row = db
        .prepare(`SELECT trade_date FROM equity_daily WHERE ticker = ? AND trade_date <= ? ORDER BY trade_date DESC LIMIT 1`)
        .get(heldTicker(), lastMonthEnd) as { trade_date: string };
      db.prepare(`UPDATE equity_daily SET close = close * 0.97 WHERE ticker = ? AND trade_date = ?`).run(heldTicker(), row.trade_date);
    });
    expect(differing).toEqual([]);
  }, 300_000);

  it("a restated dollar of yesterday", async () => {
    const { differing } = await changeParity((today) => {
      const row = db.prepare(`SELECT date FROM fx_daily WHERE date < ? ORDER BY date DESC LIMIT 1`).get(today) as { date: string };
      db.prepare(`UPDATE fx_daily SET clp_per_usd = clp_per_usd * 1.01 WHERE date = ?`).run(row.date);
    });
    expect(differing).toEqual([]);
  }, 300_000);

  it("a movement found ten days late", async () => {
    const { differing } = await changeParity((today) => {
      const checking = (
        db
          .prepare(
            `SELECT a.id FROM accounts a JOIN asset_groups g ON g.id = a.asset_group_id
             WHERE g.slug LIKE '%cuenta_corriente%' ORDER BY a.id LIMIT 1`
          )
          .get() as { id: number }
      ).id;
      insertMovement({ accountId: checking, amount: -54_321, currency: "clp", occurredOn: chileCalendarAddDays(today, -10), note: TRIM_NOTE, evidence: APP_EVIDENCE });
    });
    expect(differing).toEqual([]);
  }, 300_000);
});
