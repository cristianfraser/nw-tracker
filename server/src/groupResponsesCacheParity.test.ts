import { afterAll, describe, expect, it } from "vitest";
import { cacheKeyGroupResponse } from "./cacheFamilies.js";
import { clearAggregationCache, getAggregationCached } from "./cacheRegistry.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { db } from "./db.js";
import { getGroupConsolidatedMonthlyRows, getGroupConsolidatedTables } from "./groupConsolidatedTables.js";
import { groupDailySeriesResponse } from "./groupDailySeriesResponse.js";
import { getGroupMonthlyPlSeries } from "./groupMonthlyPlSeries.js";
import { getGroupValuationTimeseries } from "./valuationTimeseries.js";

/**
 * Every group response (tables, monthly P/L, valuation, rows, daily series) served from the cache
 * equals a build with nothing cached, before and after a write. Its own file, apart from
 * `requestPathCaches.test.ts`, so the two run on separate forks.
 */
afterAll(() => clearAggregationCache());

describe("group responses share one consolidation", () => {
  function groupPayloads(): Map<string, string> {
    const out = new Map<string, string>();
    const slugs = (db.prepare(`SELECT slug FROM portfolio_groups ORDER BY id`).all() as { slug: string }[]).map((r) => r.slug);
    for (const slug of slugs) {
      for (const unit of ["clp", "usd"] as const) {
        const resp = <T,>(kind: string, build: () => T) => out.set(`${kind}|${slug}|${unit}`, JSON.stringify(getAggregationCached(cacheKeyGroupResponse(kind, slug, unit), build)));
        resp("consolidated_tables", () => getGroupConsolidatedTables(slug, unit));
        resp("monthly_pl_series", () => getGroupMonthlyPlSeries(slug, unit, { groupedBlocks: true }));
        resp("valuation_ts", () => getGroupValuationTimeseries(slug, unit, undefined, { groupedBlocks: true }));
        out.set(`rows|${slug}|${unit}`, JSON.stringify(getGroupConsolidatedMonthlyRows(slug, unit)));
        for (const days of [90, 0]) {
          out.set(`daily|${slug}|${unit}|${days}`, JSON.stringify(groupDailySeriesResponse(slug, unit, days, days === 0)));
        }
      }
    }
    return out;
  }
  function uncached(): Map<string, string> {
    let out = new Map<string, string>();
    try {
      db.transaction(() => {
        out = groupPayloads();
        throw new Error("rollback");
      })();
    } catch (e) {
      if (!(e instanceof Error) || e.message !== "rollback") throw e;
    }
    return out;
  }

  it("cached responses equal a build without caches, before and after a write", () => {
    clearAggregationCache();
    const cached = groupPayloads();
    expect(groupPayloads()).toEqual(cached);
    const fresh = uncached();
    expect([...fresh.keys()].filter((k) => cached.get(k) !== fresh.get(k))).toEqual([]);

    const accountId = (
      db.prepare(`SELECT account_id AS id FROM movements WHERE account_id IS NOT NULL AND currency = 'clp' LIMIT 1`).get() as {
        id: number;
      }
    ).id;
    const id = Number(
      db
        .prepare(`INSERT INTO movements (account_id, amount_minor, currency, occurred_on, note) VALUES (?, 54321, 'clp', ?, 'vitest:group-responses')`)
        .run(accountId, chileCalendarTodayYmd()).lastInsertRowid
    );
    try {
      const afterWrite = groupPayloads();
      expect([...afterWrite.keys()].some((k) => afterWrite.get(k) !== cached.get(k))).toBe(true);
      const freshAfter = uncached();
      expect([...freshAfter.keys()].filter((k) => afterWrite.get(k) !== freshAfter.get(k))).toEqual([]);
    } finally {
      db.prepare(`DELETE FROM movements WHERE id = ?`).run(id);
      clearAggregationCache();
    }
  }, 300_000);
});
