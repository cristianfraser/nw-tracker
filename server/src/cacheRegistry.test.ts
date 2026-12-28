import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CACHE_FAMILIES,
  EXPENSE_METADATA_TABLES,
  cacheKeyAccountMonthlyPerf,
  cacheKeyCcBillingDetail,
  cacheKeyCcBillingPart,
  cacheKeyCalendar,
  cacheKeyCheckingBalance,
  cacheKeyDashboardPageBundle,
  cacheKeyFlowsInputs,
  cacheKeyGroupClosingByDate,
  cacheKeyGroupConsolidatedMonthly,
  familyReadsTable,
  type CacheFamily,
  type CacheFamilyName,
} from "./cacheFamilies.js";
import {
  aggregationCacheHasForTest,
  cacheFamilyOfKeyForTest,
  clearAggregationCache,
  getAggregationCached,
  invalidateMarketDataAggregations,
  setAggregationInvalidationListener,
} from "./cacheRegistry.js";
import { db } from "./db.js";
import { forgetChangeLogPositionForTest } from "./markInputChanges.js";
import { withoutChurn } from "./rederivation.js";
import {
  CURRENT_MARK_INPUT_SPECS,
  UNLOGGED_TABLES,
  WRITE_LOGGED_TABLES,
  markInputTriggerNames,
  writeLogTriggerNames,
} from "./markInputTriggers.js";

/**
 * The cache registry (`cacheRegistry.ts`, families in `cacheFamilies.ts`): one store, one walk per
 * invalidation, the change log as the write signal. Synthetic keys under each family's prefix.
 */

/** One entry per family, keyed so account-scoped families name account 1. */
const SAMPLE_KEYS: Record<CacheFamilyName, string> = {
  history: "hist.vitest",
  daily_series: "daily.series|vitest",
  daily_series_response: "daily.series|response|group|vitest",
  daily_overview: "daily.overview|clp|vitest",
  net_worth_ath: "daily.overview|ath|vitest",
  daily_reference_sources: "daily.refsrc|vitest",
  depto_ledger: "depto.ledger|vitest",
  cc_billing_detail: cacheKeyCcBillingDetail(1),
  cc_billing_parts: cacheKeyCcBillingPart(1, "vitest"),
  cc_ledger: "cc.ledger|account|vitest",
  account_monthly_perf: cacheKeyAccountMonthlyPerf(1, "clp"),
  group_consolidated_monthly: `${cacheKeyGroupConsolidatedMonthly("vitest", "clp")}|1:x`,
  group_closing_by_date: cacheKeyGroupClosingByDate("vitest", "clp"),
  group_tab_rows: "group.tab_rows|vitest|",
  benchmark_comparison: "benchmark.comparison|pg:vitest|vitest|clp",
  home_bundle: cacheKeyDashboardPageBundle("clp"),
  home_bundle_parts: "dashboard.page_bundle|part|upcoming|clp|2026-01-01",
  account_detail_bundle: "dashboard.page_bundle|account_detail|vitest",
  group_responses: "dashboard.page_bundle|group|vitest",
  sidebar_nav: "dashboard.page_bundle|sidebar_nav",
  dashboard_overview: "dashboard.page_bundle|overview|vitest",
  dashboard_account_rows: "dashboard.page_bundle|account_row|vitest",
  dashboard_account_rows_list: "dashboard.page_bundle|account_rows|vitest",
  dashboard_nav: "dashboard.page_bundle|nav_snapshot|vitest",
  flows_overview: "flows.overview|vitest",
  flows_inputs: cacheKeyFlowsInputs("vitest"),
  checking_balance: cacheKeyCheckingBalance(1, "2026-01-01", "2026-01-01"),
  calendar: cacheKeyCalendar("clp", "2026-12", 6),
};

const FAMILY_NAMES = Object.keys(CACHE_FAMILIES) as CacheFamilyName[];

function sampleKey(name: CacheFamilyName): string {
  const key = SAMPLE_KEYS[name];
  if (key === undefined) throw new Error(`cacheRegistry.test: no sample key for family ${name}`);
  return key;
}

function familyOf(name: CacheFamilyName): CacheFamily {
  const family = CACHE_FAMILIES[name];
  if (family === undefined) throw new Error(`cacheRegistry.test: no family ${name}`);
  return family;
}

function seedEveryFamily(): void {
  for (const name of FAMILY_NAMES) getAggregationCached(sampleKey(name), () => ({ family: name }));
}

/** The families whose sample entry is gone. */
function droppedFamilies(): CacheFamilyName[] {
  return FAMILY_NAMES.filter((name) => !aggregationCacheHasForTest(sampleKey(name))).sort();
}

const VALUATION = FAMILY_NAMES.filter((n) => familyOf(n).reads === "valuation");
const ANY = FAMILY_NAMES.filter((n) => familyOf(n).reads === "any");

function tableNames(): string[] {
  return (
    db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'vitest\\_%' ESCAPE '\\'`)
      .all() as { name: string }[]
  ).map((r) => r.name);
}

describe("cache registry", () => {
  beforeEach(() => clearAggregationCache());

  it("caches build results by key", () => {
    let n = 0;
    const read = () =>
      getAggregationCached("daily.series|vitest-a", () => {
        n += 1;
        return n;
      });
    expect(read()).toBe(1);
    expect(read()).toBe(1);
    expect(n).toBe(1);
  });

  it("every key belongs to a family, the longest prefix winning", () => {
    for (const name of FAMILY_NAMES) expect(cacheFamilyOfKeyForTest(sampleKey(name))).toBe(name);
    expect(() => getAggregationCached("nobody|x", () => 1)).toThrow(/no registered family/);
  });

  it("every table is either write-logged or declared unlogged, and every logged table has its triggers", () => {
    const logged = new Set(WRITE_LOGGED_TABLES);
    const unlogged = new Set(UNLOGGED_TABLES);
    for (const t of tableNames()) {
      expect(logged.has(t) || unlogged.has(t), `table ${t} is in neither list (markInputTriggers.ts)`).toBe(true);
    }
    for (const t of EXPENSE_METADATA_TABLES) expect(logged.has(t), `metadata table ${t} is not logged`).toBe(true);
    for (const s of CURRENT_MARK_INPUT_SPECS) expect(logged.has(s.table), `mark table ${s.table} is not logged`).toBe(true);
    const triggers = new Set(
      (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'trigger'`).all() as { name: string }[]).map((r) => r.name)
    );
    for (const name of [...markInputTriggerNames(), ...writeLogTriggerNames()]) {
      expect(triggers.has(name), `trigger ${name}`).toBe(true);
    }
  });

  it("a mark write naming an account drops every global family and only that account's scoped entries", () => {
    seedEveryFamily();
    const other = (k: string) => k.replace("|1", "|2");
    for (const name of FAMILY_NAMES.filter((n) => familyOf(n).accountScoped)) {
      getAggregationCached(other(sampleKey(name)), () => ({ other: true }));
    }
    const account = db.prepare(`SELECT id FROM accounts ORDER BY id LIMIT 1`).get() as { id: number };
    expect(account.id).toBe(1);
    db.prepare(`INSERT INTO valuations (account_id, as_of_date, value, currency) VALUES (1, '1999-01-31', 1, 'clp')`).run();
    try {
      // Bug 5 (docs/untangle-plan.md): the monthly families drop on a mark change too.
      expect(droppedFamilies()).toEqual([...FAMILY_NAMES].sort());
      for (const name of FAMILY_NAMES.filter((n) => familyOf(n).accountScoped)) {
        expect(aggregationCacheHasForTest(other(sampleKey(name))), name).toBe(true);
      }
    } finally {
      db.prepare(`DELETE FROM valuations WHERE account_id = 1 AND as_of_date = '1999-01-31'`).run();
    }
  });

  it("a mark write every account reads drops every family", () => {
    seedEveryFamily();
    db.prepare(`INSERT INTO uf_daily (date, clp_per_uf) VALUES ('1900-01-01', 1)`).run();
    try {
      expect(droppedFamilies()).toEqual([...FAMILY_NAMES].sort());
    } finally {
      db.prepare(`DELETE FROM uf_daily WHERE date = '1900-01-01'`).run();
    }
  });

  it("a market row drops a family that declares its market reads only when it reads that table", () => {
    const readers = (table: string) => FAMILY_NAMES.filter((n) => familyReadsTable(familyOf(n), table)).sort();
    expect(readers("equity_daily")).not.toContain("flows_inputs");
    expect(readers("fx_daily")).toContain("flows_inputs");
    const held = (
      db.prepare(`SELECT equity_ticker AS t FROM accounts WHERE equity_ticker IS NOT NULL ORDER BY id LIMIT 1`).get() as { t: string }
    ).t;
    seedEveryFamily();
    // A close of a held ticker: a mark row naming its holders.
    db.prepare(`INSERT INTO equity_daily (ticker, trade_date, close, currency) VALUES (?, '1900-01-02', 1, 'usd')`).run(held);
    try {
      const global = (names: CacheFamilyName[]) => names.filter((n) => !familyOf(n).accountScoped);
      expect(global(droppedFamilies())).toEqual(global(FAMILY_NAMES.filter((n) => n !== "flows_inputs")).sort());
      seedEveryFamily();
      db.prepare(`INSERT INTO fx_daily (date, clp_per_usd) VALUES ('1900-01-02', 1)`).run();
      expect(droppedFamilies()).toEqual([...FAMILY_NAMES].sort());
    } finally {
      db.prepare(`DELETE FROM equity_daily WHERE ticker = ? AND trade_date = '1900-01-02'`).run(held);
      db.prepare(`DELETE FROM fx_daily WHERE date = '1900-01-02'`).run();
    }
  });

  it("a write of a table no flows input reads (an import's batch record) keeps them", () => {
    expect(familyReadsTable(familyOf("flows_inputs"), "import_batches")).toBe(false);
    seedEveryFamily();
    const id = Number(
      db.prepare(`INSERT INTO import_batches (kind, filename, status, raw_text) VALUES ('vitest_registry', NULL, 'completed', '{}')`).run()
        .lastInsertRowid
    );
    try {
      expect(droppedFamilies()).toEqual(ANY.filter((n) => n !== "flows_inputs").sort());
    } finally {
      db.prepare(`DELETE FROM import_batches WHERE id = ?`).run(id);
    }
  });

  it("a write to expense metadata drops only the families that read every table", () => {
    seedEveryFamily();
    db.prepare(`INSERT INTO cc_expense_categories (slug, label) VALUES ('vitest-registry', 'Vitest')`).run();
    try {
      expect(droppedFamilies()).toEqual([...ANY].sort());
    } finally {
      db.prepare(`DELETE FROM cc_expense_categories WHERE slug = 'vitest-registry'`).run();
    }
  });

  it("a write to a valuation table outside the mark inputs drops the valuation and any families", () => {
    seedEveryFamily();
    // An unwatched column of a mark table logs a write row (not a mark row).
    const notes = (db.prepare(`SELECT notes FROM accounts WHERE id = 1`).get() as { notes: string | null }).notes;
    db.prepare(`UPDATE accounts SET notes = ? WHERE id = 1`).run(`${notes ?? ""} vitest-registry`);
    try {
      expect(droppedFamilies()).toEqual([...VALUATION, ...ANY].sort());
    } finally {
      db.prepare(`UPDATE accounts SET notes = ? WHERE id = 1`).run(notes);
    }
  });

  it("machine bookkeeping (jobs, run log, messages) drops nothing", () => {
    seedEveryFamily();
    db.prepare(`INSERT INTO app_messages (kind, title, body) VALUES ('log', 'vitest-registry', '')`).run();
    db.prepare(`DELETE FROM app_messages WHERE title = 'vitest-registry'`).run();
    expect(droppedFamilies()).toEqual([]);
  });

  it("a rejected build evicts only its own entry", async () => {
    getAggregationCached("daily.series|vitest-kept", () => 1);
    const failing = getAggregationCached("daily.series|vitest-fails", () => Promise.reject(new Error("boom")));
    await expect(failing).rejects.toThrow("boom");
    expect(aggregationCacheHasForTest("daily.series|vitest-fails")).toBe(false);
    expect(aggregationCacheHasForTest("daily.series|vitest-kept")).toBe(true);
  });

  it("a transaction's entries and trims go once it ends, rolled back or not", () => {
    const tx = db.transaction(() => {
      db.prepare(`INSERT INTO valuations (account_id, as_of_date, value, currency) VALUES (1, '1999-02-28', 1, 'clp')`).run();
      getAggregationCached(cacheKeyAccountMonthlyPerf(1, "clp"), () => ({ inTx: true }));
      throw new Error("rollback");
    });
    expect(() => tx()).toThrow("rollback");
    expect(aggregationCacheHasForTest(cacheKeyAccountMonthlyPerf(1, "clp"))).toBe(false);
    // The rolled-back row's id is handed out again: a later write is still seen.
    getAggregationCached(cacheKeyAccountMonthlyPerf(1, "clp"), () => ({ after: true }));
    db.prepare(`INSERT INTO valuations (account_id, as_of_date, value, currency) VALUES (1, '1999-03-31', 1, 'clp')`).run();
    try {
      expect(aggregationCacheHasForTest(cacheKeyAccountMonthlyPerf(1, "clp"))).toBe(false);
    } finally {
      db.prepare(`DELETE FROM valuations WHERE account_id = 1 AND as_of_date = '1999-03-31'`).run();
    }
  });

  const KEY = cacheKeyAccountMonthlyPerf(1, "clp");
  const insertPoint = (day: string, value: number) =>
    db.prepare(`INSERT INTO valuations (account_id, as_of_date, value, currency) VALUES (1, ?, ?, 'clp')`).run(day, value);
  const cachedPoint = () =>
    getAggregationCached(KEY, () => (db.prepare(`SELECT value AS v FROM valuations WHERE account_id = 1 AND as_of_date = '1999-02-28'`).get() as { v: number } | undefined)?.v ?? null);
  /** What `body` returns, read in a transaction that is then rolled back; nothing is read after it. */
  const refused = <T>(body: () => T): T => {
    const out: T[] = [];
    expect(() =>
      db.transaction(() => {
        out.push(body());
        throw new Error("refused");
      })()
    ).toThrow("refused");
    return out[0]!;
  };

  it("a transaction begun right after a rolled-back one reads its own rows, with nothing read between them", () => {
    expect(cachedPoint()).toBeNull();
    // Several rows, so the refused transaction goes further down the change log than the next ones.
    const refusedDocument = (value: number) => () => {
      for (const day of ["1999-01-29", "1999-01-30", "1999-01-31"]) insertPoint(day, 1);
      insertPoint("1999-02-28", value);
      return cachedPoint();
    };
    expect(refused(refusedDocument(1))).toBe(1);
    // One that writes nothing: the refused row is not there.
    expect(refused(cachedPoint)).toBeNull();
    expect(refused(refusedDocument(2))).toBe(2);
    db.transaction(() => {
      insertPoint("1999-02-28", 3);
      expect(cachedPoint()).toBe(3);
    })();
    try {
      expect(cachedPoint()).toBe(3);
    } finally {
      db.prepare(`DELETE FROM valuations WHERE account_id = 1 AND as_of_date = '1999-02-28'`).run();
    }
  });

  it("the first lookup of a process may happen inside a transaction, which sees what it writes later", () => {
    clearAggregationCache();
    forgetChangeLogPositionForTest();
    refused(() => {
      expect(cachedPoint()).toBeNull();
      insertPoint("1999-02-28", 1);
      expect(cachedPoint()).toBe(1);
    });
    expect(cachedPoint()).toBeNull();
  });

  it("historical market data drops the market families and notifies the listener", () => {
    seedEveryFamily();
    let notified = 0;
    setAggregationInvalidationListener(() => {
      notified += 1;
    });
    try {
      invalidateMarketDataAggregations();
    } finally {
      setAggregationInvalidationListener(null);
    }
    expect(notified).toBe(1);
    expect(droppedFamilies()).toEqual(FAMILY_NAMES.filter((n) => familyOf(n).historicalMarket).sort());
    // The card billing detail stays (cards do not read market quotes).
    expect(aggregationCacheHasForTest(cacheKeyCcBillingDetail(1))).toBe(true);
  });

  it("an unscoped live tick drops the live-affected families and keeps the history tier", () => {
    seedEveryFamily();
    invalidateMarketDataAggregations("live_tail");
    expect(droppedFamilies()).toEqual(FAMILY_NAMES.filter((n) => familyOf(n).liveTick === "affected").sort());
    expect(aggregationCacheHasForTest("hist.vitest")).toBe(true);
  });

  describe("Chile calendar day rollover", () => {
    afterEach(() => vi.useRealTimers());

    it("drops all cached entries when the day rolls over", () => {
      vi.useFakeTimers();
      // Late on June 30 in Chile (UTC-4): a long-running server warms the cache before midnight.
      vi.setSystemTime(new Date("2026-06-30T22:00:00-04:00"));
      let builds = 0;
      const build = () => {
        builds += 1;
        return builds;
      };

      expect(getAggregationCached("daily.series|rollover", build)).toBe(1);
      expect(getAggregationCached("daily.series|rollover", build)).toBe(1); // cached, no rebuild

      // Clock advances past midnight into July — cache must rebuild with the new "today".
      vi.setSystemTime(new Date("2026-07-01T01:00:00-04:00"));
      expect(getAggregationCached("daily.series|rollover", build)).toBe(2);
      expect(builds).toBe(2);

      // Same day again keeps the freshly built value cached.
      expect(getAggregationCached("daily.series|rollover", build)).toBe(2);
      expect(builds).toBe(2);
    });
  });

  it("a write on this connection is seen by the next lookup, even in the same synchronous stretch", () => {
    const account = db.prepare(`SELECT id FROM accounts ORDER BY id LIMIT 1`).get() as { id: number };
    let builds = 0;
    const read = () => getAggregationCached("daily.series|vitest-stretch", () => ++builds);
    expect(read()).toBe(1);
    expect(read()).toBe(1);
    db.prepare(
      `INSERT INTO movements (account_id, amount_minor, currency, occurred_on, note) VALUES (?, 1, 'clp', '2020-01-02', 'vitest-stretch-write')`
    ).run(account.id);
    try {
      // The trigger logged the write; the lookup must apply it before serving.
      expect(read()).toBe(2);
    } finally {
      db.prepare(`DELETE FROM movements WHERE note = 'vitest-stretch-write'`).run();
    }
    expect(read()).toBe(3);
  });

  it("another connection's commit is seen once the stretch ends; its machine writes drop nothing", async () => {
    const { default: Database } = await import("better-sqlite3");
    let builds = 0;
    const read = () => getAggregationCached("flows.overview|vitest-other-connection", () => ++builds);
    expect(read()).toBe(1);
    const other = new Database(db.name);
    try {
      other.prepare(`INSERT INTO app_messages (kind, title, body) VALUES ('log', 'vitest-other-connection', '')`).run();
      await Promise.resolve();
      expect(read()).toBe(1);
      other.prepare(`INSERT INTO cc_expense_categories (slug, label) VALUES ('vitest-other-connection', 'Vitest')`).run();
      await Promise.resolve();
      expect(read()).toBe(2);
    } finally {
      other.prepare(`DELETE FROM app_messages WHERE title = 'vitest-other-connection'`).run();
      other.prepare(`DELETE FROM cc_expense_categories WHERE slug = 'vitest-other-connection'`).run();
      other.close();
    }
  });

  it("an update writing the same values, and a re-derivation that changes nothing, log nothing", () => {
    const maxId = () => (db.prepare(`SELECT COALESCE(MAX(id), 0) AS id FROM mark_input_changes`).get() as { id: number }).id;
    db.prepare(`INSERT INTO cc_expense_categories (slug, label) VALUES ('vitest-churn', 'Vitest')`).run();
    seedEveryFamily();
    const before = maxId();
    try {
      db.prepare(`UPDATE cc_expense_categories SET label = label`).run();
      withoutChurn(["cc_expense_categories"], [], () => {
        db.prepare(`DELETE FROM cc_expense_categories WHERE slug = 'vitest-churn'`).run();
        db.prepare(`INSERT INTO cc_expense_categories (slug, label) VALUES ('vitest-churn', 'Vitest')`).run();
      });
      expect(maxId()).toBe(before);
      expect(droppedFamilies()).toEqual([]);
    } finally {
      db.prepare(`DELETE FROM cc_expense_categories WHERE slug = 'vitest-churn'`).run();
    }
  });

  it("a re-derivation that reads its own writes, rolled back inside a transaction, leaves later writes seen", () => {
    let builds = 0;
    const read = () => getAggregationCached("flows.overview|vitest-savepoint", () => ++builds);
    db.prepare(`INSERT INTO cc_expense_categories (slug, label) VALUES ('vitest-churn', 'Vitest')`).run();
    try {
      db.transaction(() => {
        withoutChurn(
          ["cc_expense_categories"],
          [],
          () => {
            db.prepare(`DELETE FROM cc_expense_categories WHERE slug = 'vitest-churn'`).run();
            db.prepare(`INSERT INTO cc_expense_categories (slug, label) VALUES ('vitest-churn', 'Vitest')`).run();
            // Applies the savepoint's change rows, which the rollback then takes back.
            read();
          },
          { readsOwnWrites: true }
        );
        const built = read();
        // This write's change row reuses an id the rolled-back rows had: it must still drop the entry.
        db.prepare(`INSERT INTO cc_expense_categories (slug, label) VALUES ('vitest-churn-after', 'Vitest')`).run();
        expect(read()).toBe(built + 1);
      })();
    } finally {
      db.prepare(`DELETE FROM cc_expense_categories WHERE slug IN ('vitest-churn', 'vitest-churn-after')`).run();
    }
  });
});
