/**
 * The warm's conditions: `cache-warm` (a lane that failed, ended once no lane is failing) and the
 * identity checks that throw (`check-failed:series-identity:<unit>`, `check-failed:pl-identity:<unit>`,
 * ended by the unit's next check that completes). The checks are fakes: what they compare is
 * `seriesIdentity.test.ts` / `plIdentity.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "./db.js";
import { checkFailedConditionKey } from "./checkFailures.js";
import {
  CACHE_WARM_CONDITION_KEY,
  checkPlIdentityAfterWarm,
  checkSeriesIdentityAfterWarm,
  noteWarmLaneOutcome,
  resetWarmLaneStateForTest,
} from "./dashboardCacheWarmer.js";
import { warmedDisplayUnits } from "./displayUnits.js";
import type { checkSeriesIdentity } from "./seriesIdentity.js";
import type { checkPlIdentityOncePerDay } from "./plIdentity.js";

const rows = (key: string) =>
  db
    .prepare(`SELECT resolved_at FROM app_messages WHERE kind = 'notification' AND condition_key = ? ORDER BY id`)
    .all(key) as { resolved_at: string | null }[];
const open = (key: string) => rows(key).filter((r) => r.resolved_at == null).length;

const keys = () => [
  CACHE_WARM_CONDITION_KEY,
  ...warmedDisplayUnits().flatMap((u) => [checkFailedConditionKey("series-identity", u), checkFailedConditionKey("pl-identity", u)]),
];

beforeEach(() => {
  resetWarmLaneStateForTest();
  vi.spyOn(console, "error").mockImplementation(() => {});
  for (const k of keys()) db.prepare(`DELETE FROM app_messages WHERE condition_key = ?`).run(k);
});
afterEach(() => {
  for (const k of keys()) db.prepare(`DELETE FROM app_messages WHERE condition_key = ?`).run(k);
  resetWarmLaneStateForTest();
});

describe("cache-warm", () => {
  it("a failed warm raises it once; the next complete warm resolves it", () => {
    noteWarmLaneOutcome("warm", { ok: false, reason: "boot", error: new Error("vitest warm broke") });
    noteWarmLaneOutcome("warm", { ok: false, reason: "invalidation", error: new Error("vitest warm broke") });
    expect(rows(CACHE_WARM_CONDITION_KEY)).toHaveLength(1);
    noteWarmLaneOutcome("warm", { ok: true });
    expect(open(CACHE_WARM_CONDITION_KEY)).toBe(0);
  });

  it("stays open while the slow lane still fails, whatever the main warm does", () => {
    noteWarmLaneOutcome("slow-lane", { ok: false, reason: "every warmed unit", error: new Error("vitest slow lane broke") });
    noteWarmLaneOutcome("warm", { ok: true });
    expect(open(CACHE_WARM_CONDITION_KEY)).toBe(1);
    noteWarmLaneOutcome("slow-lane", { ok: true });
    expect(open(CACHE_WARM_CONDITION_KEY)).toBe(0);
  });
});

describe("identity checks that throw", () => {
  const units = warmedDisplayUnits();
  const throwingSeries = (async () => {
    throw new Error("vitest series check broke");
  }) as unknown as typeof checkSeriesIdentity;
  const completingSeries = (async (unit: string) => ({ unit, checked: 0, differences: [] })) as unknown as typeof checkSeriesIdentity;

  it("series identity: one condition per unit, ended by the unit's next check that completes", async () => {
    await checkSeriesIdentityAfterWarm(throwingSeries);
    await checkSeriesIdentityAfterWarm(throwingSeries);
    for (const u of units) expect(rows(checkFailedConditionKey("series-identity", u))).toHaveLength(1);
    await checkSeriesIdentityAfterWarm(completingSeries);
    for (const u of units) expect(open(checkFailedConditionKey("series-identity", u))).toBe(0);
  });

  it("P/L identity: a day already checked (null) ends nothing; a check that completes does", async () => {
    const throwing = (async () => {
      throw new Error("vitest P/L check broke");
    }) as unknown as typeof checkPlIdentityOncePerDay;
    await checkPlIdentityAfterWarm(throwing);
    for (const u of units) expect(open(checkFailedConditionKey("pl-identity", u))).toBe(1);
    await checkPlIdentityAfterWarm((async () => null) as unknown as typeof checkPlIdentityOncePerDay);
    for (const u of units) expect(open(checkFailedConditionKey("pl-identity", u))).toBe(1);
    await checkPlIdentityAfterWarm((async (unit: string) => ({ unit, checked: 3, differences: [] })) as unknown as typeof checkPlIdentityOncePerDay);
    for (const u of units) expect(open(checkFailedConditionKey("pl-identity", u))).toBe(0);
  });
});
