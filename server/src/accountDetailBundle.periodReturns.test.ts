import { describe, expect, it } from "vitest";
import { buildAccountDetailBundle } from "./accountDetailBundle.js";
import { computePeriodReturns, PERIOD_RETURN_ORDER } from "./periodReturns.js";
import { isInvestmentPerformanceAccount } from "./portfolioGroupTree.js";
import { monthlyPerfForAccountId } from "./groupMonthlyPerfConsolidation.js";
import { db } from "./db.js";
import { resolveAccountDailySeries } from "./groupDailySeries.js";
import { withDailyChainedReturns } from "./periodReturnsDaily.js";
import { benchmarkComparisonForAccount } from "./benchmarkComparison.js";
import { getBenchmark } from "./benchmarkLevels.js";
import { warmedDisplayUnits } from "./displayUnits.js";

/** The test person's first account filed under this asset group. */
function accountIdInAssetGroup(slug: string): number {
  const row = db
    .prepare(`SELECT a.id FROM accounts a JOIN asset_groups g ON g.id = a.asset_group_id WHERE g.slug = ? ORDER BY a.id LIMIT 1`)
    .get(slug) as { id: number } | undefined;
  if (row == null) throw new Error(`the test person has no account under ${slug}`);
  return row.id;
}

/** First account with a Rentabilidad table that has monthly perf rows. */
function findInvestmentAccountId(): number | null {
  const rows = db.prepare(`SELECT id FROM accounts ORDER BY id`).all() as { id: number }[];
  for (const { id } of rows) {
    if (!isInvestmentPerformanceAccount(id)) continue;
    const perf = monthlyPerfForAccountId(id, "clp");
    if (perf && perf.monthly.length > 0) return id;
  }
  return null;
}

describe("accountDetailBundle period_returns", () => {
  it("attaches period returns wired from the same monthly rows for an account with a Rentabilidad table", async () => {
    const accountId = findInvestmentAccountId();
    if (accountId == null) return; // synthetic DB may lack a populated investment account

    const bundle = await buildAccountDetailBundle(accountId, "clp", "monthly");
    expect(bundle?.period_returns).not.toBeNull();
    // d1/w1 lead, then the monthly windows.
    expect(bundle!.period_returns!.periods.map((c) => c.period)).toEqual([
      "d1",
      "w1",
      ...PERIOD_RETURN_ORDER,
    ]);

    // The month windows are the monthly builder's windows and pesos, their % chained from the
    // account's own daily returns.
    const acc = db
      .prepare(
        `SELECT a.id AS account_id, a.name, g.slug AS bucket_slug, a.import_key
         FROM accounts a JOIN asset_groups g ON g.id = a.asset_group_id WHERE a.id = ?`
      )
      .get(accountId) as { account_id: number; name: string; bucket_slug: string; import_key: string | null };
    const expected = withDailyChainedReturns(
      computePeriodReturns(bundle!.monthly_performance!.monthly, "clp"),
      resolveAccountDailySeries(acc, "clp", 0).points
    )!;
    expect(bundle!.period_returns!.periods.slice(2)).toEqual(expected.periods);
  });

  it("a cash account — a bank's pesos, a broker's dollars — has period returns and a benchmark row in every core unit", async () => {
    const mortgage = getBenchmark("mortgage");
    if (mortgage == null) throw new Error("the test person has no mortgage benchmark");
    for (const slug of ["cash_eqs__cuenta_corriente", "cash_eqs__cash_savings__broker_usd__usd"]) {
      const id = accountIdInAssetGroup(slug);
      expect(isInvestmentPerformanceAccount(id)).toBe(true);
      for (const unit of warmedDisplayUnits()) {
        const bundle = await buildAccountDetailBundle(id, unit, "monthly");
        expect(bundle?.period_returns?.periods.length ?? 0).toBeGreaterThan(0);
        const comparison = benchmarkComparisonForAccount(id, mortgage, unit);
        expect(comparison?.periods.length ?? 0).toBeGreaterThan(0);
      }
    }
  });

  it("a card has neither (a debt's P/L is a cost, not a return)", async () => {
    const id = accountIdInAssetGroup("credit_cards__credit_card");
    expect(isInvestmentPerformanceAccount(id)).toBe(false);
    const bundle = await buildAccountDetailBundle(id, "clp", "monthly");
    expect(bundle?.period_returns ?? null).toBeNull();
  });
});
