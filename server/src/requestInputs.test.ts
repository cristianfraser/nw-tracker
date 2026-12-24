import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { clearAggregationCache } from "./cacheRegistry.js";
import { cacheKeyDailyOverview } from "./cacheFamilies.js";
import { runDashboardCacheWarmSteps } from "./dashboardCacheWarmer.js";
import { buildDashboardNavContext } from "./dashboardAccounts.js";
import { buildDashboardPageBundle } from "./dashboardPageBundle.js";
import { db } from "./db.js";
import { getDashboardOverviewDaily } from "./dashboardOverviewDaily.js";
import { buildFlowsOverviewPayload } from "./flowsOverview.js";
import { groupPeriodReturnsResponse } from "./groupPagePayloads.js";
import { buildRequestInputs, buildRequestInputsUnlessCached, HOME_BUNDLE_INPUTS } from "./requestInputs.js";

beforeEach(() => clearAggregationCache());
afterAll(() => clearAggregationCache());

/** Macrotasks that ran while `work` was under way: the turns a health check could be answered in. */
async function turnsDuring(work: () => Promise<unknown>): Promise<number> {
  let turns = 0;
  let running = true;
  const tick = () => {
    turns += 1;
    if (running) setImmediate(tick);
  };
  setImmediate(tick);
  await work();
  running = false;
  return turns;
}

describe("request inputs", () => {
  it("leave the payloads as a build in one go makes them, in two units", async () => {
    for (const unit of ["clp", "usd"] as const) {
      const payloads = async () => [
        await buildDashboardNavContext(unit, "liabilities"),
        buildFlowsOverviewPayload(unit, "split", null),
        getDashboardOverviewDaily(unit, 90),
        groupPeriodReturnsResponse("net_worth", unit),
      ];
      clearAggregationCache();
      const inOneGo = JSON.stringify(await payloads());
      clearAggregationCache();
      await buildRequestInputs(HOME_BUNDLE_INPUTS, unit);
      expect(JSON.stringify(await payloads())).toBe(inOneGo);
    }
  }, 30_000);

  it("built for two units while the cache warms leave what a build in one go makes", async () => {
    const payloads = async () =>
      JSON.stringify([
        await buildDashboardPageBundle("clp"),
        await buildDashboardPageBundle("usd"),
        buildFlowsOverviewPayload("usd", "split", null),
        getDashboardOverviewDaily("usd", 90),
        groupPeriodReturnsResponse("net_worth", "clp"),
      ]);
    // Nothing here waits for a warm: the reference is what the synchronous builders make alone.
    buildFlowsOverviewPayload("usd", "split", null);
    getDashboardOverviewDaily("usd", 90);
    groupPeriodReturnsResponse("net_worth", "clp");
    const inOneGo = await payloads();
    clearAggregationCache();
    await Promise.all([
      runDashboardCacheWarmSteps({ visitedPlan: { groups: [], accounts: [], navContexts: [] } }),
      buildRequestInputs(HOME_BUNDLE_INPUTS, "clp"),
      buildRequestInputs(HOME_BUNDLE_INPUTS, "usd"),
      buildDashboardPageBundle("usd"),
    ]);
    expect(await payloads()).toBe(inOneGo);
  }, 30_000);

  it("give the event loop back while they build", async () => {
    // A clock on which every piece takes longer than a stretch may: each one gives the loop back.
    let clock = 0;
    const spy = vi.spyOn(performance, "now").mockImplementation(() => (clock += 1_000));
    const turns = await turnsDuring(() => buildRequestInputs(["daily"], "clp"));
    spy.mockRestore();
    expect(turns).toBeGreaterThan(10);
  });

  it("let the event loop turn between the requests that shared a build", async () => {
    let turns = 0;
    const at: number[] = [];
    let running = true;
    const tick = () => {
      turns += 1;
      if (running) setImmediate(tick);
    };
    setImmediate(tick);
    const request = async () => {
      await buildRequestInputsUnlessCached(cacheKeyDailyOverview("clp", 90), ["daily"], "clp");
      at.push(turns);
    };
    await Promise.all([request(), request(), request()]);
    running = false;
    expect(new Set(at).size).toBe(3);
  });

  it("prepare nothing inside a transaction, where the bundle builds in one go", async () => {
    const outside = JSON.stringify(await buildDashboardPageBundle("clp"));
    clearAggregationCache();
    db.exec("BEGIN");
    let inside: string;
    try {
      inside = JSON.stringify(await buildDashboardPageBundle("clp"));
    } finally {
      db.exec("ROLLBACK");
      clearAggregationCache();
    }
    expect(inside).toBe(outside);
  }, 30_000);

  it("cost nothing when the payload is cached", async () => {
    getDashboardOverviewDaily("clp", 90);
    expect(await turnsDuring(() => buildRequestInputsUnlessCached(cacheKeyDailyOverview("clp", 90), ["daily"], "clp"))).toBe(0);
  });
});
