import { afterAll, describe, expect, it } from "vitest";
import {
  canarySnapshotOf,
  canaryUnitForDay,
  compareCanarySnapshots,
  nextCacheCanaryMs,
  runCacheCanary,
  servedCanarySnapshot,
} from "./cacheCanary.js";
import { clearAggregationCache } from "./cacheRegistry.js";
import { chileCalendarAddDays, chileCalendarTodayYmd, chileWallClockAt } from "./chileDate.js";
import { db } from "./db.js";
import { changeLogHeadId } from "./markInputChanges.js";
import { cartolaCashAccountIdOptional } from "./movementBalanceCashAccounts.js";
import { insertMovement } from "./movementWrites.js";

describe("cache canary: the compared figures", () => {
  const bundle = (points: unknown[]) => ({ ts: { overview: { points } }, inversionesPerf: { points: [] } });

  it("keeps only past figures: months before the current one, days before today", () => {
    const s = canarySnapshotOf(
      bundle([
        { as_of_date: "2026-11-30", total_nw: 10, label: "x" },
        { as_of_date: "2026-12-10", total_nw: 11 },
      ]),
      { points: [{ as_of_date: "2026-12-09", net_worth: 5, invested: null }, { as_of_date: "2026-12-10", net_worth: 6 }] },
      "2026-12-10"
    );
    expect(s).toEqual({
      "overview|2026-11-30|total_nw": 10,
      "overview_daily|2026-12-09|net_worth": 5,
      "overview_daily|2026-12-09|invested": null,
    });
  });

  it("throws on a figure that is not finite", () => {
    expect(() => canarySnapshotOf(bundle([{ as_of_date: "2026-11-30", total_nw: NaN }]), { points: [] }, "2026-12-10")).toThrow(/NaN/);
  });

  it("compares money to two coins, fractions to 1e-9, and reports a figure one side lacks", () => {
    const warm = { "o|d|total_nw": 100, "o|d|pct_month": 0.1, "o|d|gone": 1, "o|d|n": null };
    const cold = { "o|d|total_nw": 101.9, "o|d|pct_month": 0.1 + 1e-12, "o|d|n": null, "o|d|new": 2 };
    expect(compareCanarySnapshots("clp", warm, cold).map((d) => d.key)).toEqual(["o|d|gone", "o|d|new"]);
    expect(compareCanarySnapshots("clp", { ...warm, "o|d|total_nw": 98 }, cold).map((d) => d.key)).toContain("o|d|total_nw");
    expect(compareCanarySnapshots("clp", warm, { ...cold, "o|d|pct_month": 0.1001 }).map((d) => d.key)).toContain("o|d|pct_month");
  });

  it("rotates the unit by day and runs late in the Chile day", () => {
    const units = ["clp", "usd", "eur"];
    const seen = [0, 1, 2].map((i) => canaryUnitForDay(chileCalendarAddDays("2026-12-10", i), units));
    expect(new Set(seen).size).toBe(3);
    const at = nextCacheCanaryMs(Date.parse("2026-12-10T12:00:00Z"));
    expect(chileWallClockAt(new Date(at))).toMatchObject({ ymd: "2026-12-10" });
    expect(new Date(at).toISOString()).toBe("2026-12-11T02:20:00.000Z");
  });
});

describe("cache canary: cached against cold", () => {
  let planted: number | null = null;

  afterAll(() => {
    if (planted != null) db.prepare(`DELETE FROM movements WHERE id = ?`).run(planted);
    clearAggregationCache();
  });

  it("is inconclusive while the server is too young for its caches to be older than a cold build", async () => {
    expect(await runCacheCanary("clp", chileCalendarTodayYmd(), 60_000)).toMatchObject({ status: "inconclusive" });
  });

  it("finds nothing while the cache followed every write, and catches a write the change log never saw", async () => {
    clearAggregationCache();
    const today = chileCalendarTodayYmd();
    const first = await servedCanarySnapshot("clp", today);
    expect(first.cached).toEqual({ bundle: false, daily: false });
    const warm = await servedCanarySnapshot("clp", today);
    expect(warm.cached).toEqual({ bundle: true, daily: true });
    expect(Object.keys(warm.snapshot).length).toBeGreaterThan(100);
    expect(compareCanarySnapshots("clp", warm.snapshot, first.snapshot)).toEqual([]);

    // A past write on the server's own connection whose change-log rows are taken back: no cache hears of it.
    const checking = cartolaCashAccountIdOptional("cuenta_corriente");
    if (checking == null) throw new Error("the synthetic person has no checking account");
    const head = changeLogHeadId();
    planted = insertMovement({ accountId: checking, amount: 3_000_000, currency: "clp", occurredOn: chileCalendarAddDays(today, -100), note: "vitest cache canary" });
    db.prepare(`DELETE FROM mark_input_changes WHERE id > ?`).run(head);

    const stale = await servedCanarySnapshot("clp", today);
    expect(stale.snapshot).toEqual(warm.snapshot);
    clearAggregationCache();
    const cold = await servedCanarySnapshot("clp", today);
    const differences = compareCanarySnapshots("clp", stale.snapshot, cold.snapshot);
    expect(differences.length).toBeGreaterThan(0);
    expect(differences.some((d) => d.key.startsWith("overview_daily|") && d.key.endsWith("|net_worth"))).toBe(true);
  }, 120_000);
});
