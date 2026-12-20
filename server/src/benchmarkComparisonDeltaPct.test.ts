import { afterAll, describe, expect, it } from "vitest";
import { db } from "./db.js";
import { clearAggregationCache } from "./cacheRegistry.js";
import { buildAccountDetailBundle } from "./accountDetailBundle.js";
import { benchmarkComparisonForAccount, benchmarkComparisonForGroup } from "./benchmarkComparison.js";
import { getBenchmark } from "./benchmarkLevels.js";
import { getGroupPeriodReturns } from "./groupConsolidatedTables.js";
import type { PeriodReturnsPayload } from "./periodReturns.js";
import type { BenchmarkComparisonPayload } from "nw-tracker-contracts/dto/performance";

/**
 * The comparison's `delta_pct` is the % the Rentabilidad list shows minus the benchmark's, for
 * an account (whose page chains its % from daily returns) and for a group.
 */
afterAll(() => clearAggregationCache());

function expectDeltaAgainstShown(shown: PeriodReturnsPayload, cmp: BenchmarkComparisonPayload): number {
  let checked = 0;
  for (const c of cmp.periods) {
    const real = shown.periods.find((p) => p.period === c.period);
    if (real?.pct == null || c.benchmark_pct == null) {
      expect(c.delta_pct, c.period).toBeNull();
      continue;
    }
    expect(c.delta_pct, c.period).toBeCloseTo(real.pct - c.benchmark_pct, 10);
    checked++;
  }
  return checked;
}

describe("benchmark comparison delta_pct", () => {
  const uf = getBenchmark("uf");

  it("is an account's shown % minus the benchmark's", async () => {
    expect(uf).not.toBeNull();
    const ids = (db.prepare(`SELECT id FROM accounts ORDER BY id`).all() as { id: number }[]).map((r) => r.id);
    let checked = 0;
    for (const id of ids) {
      const cmp = benchmarkComparisonForAccount(id, uf!, "clp");
      if (cmp == null) continue;
      const bundle = await buildAccountDetailBundle(id, "clp", "monthly");
      expect(bundle?.period_returns, `account ${id}`).toBeTruthy();
      checked += expectDeltaAgainstShown(bundle!.period_returns!, cmp);
      if (checked >= 6) break;
    }
    expect(checked).toBeGreaterThan(0);
  });

  it("is a group's shown % minus the benchmark's", () => {
    const shown = getGroupPeriodReturns("brokerage", "clp").period_returns;
    const cmp = benchmarkComparisonForGroup("brokerage", uf!, "clp");
    expect(shown).not.toBeNull();
    expect(cmp).not.toBeNull();
    expect(expectDeltaAgainstShown(shown!, cmp!)).toBeGreaterThan(0);
  });
});
