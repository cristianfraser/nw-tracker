import { cacheEpoch, ensureCacheFresh, peekAggregationCached } from "./cacheRegistry.js";
import { cacheKeyVariantSuffix } from "./cacheDependencies.js";
import { dbInTransaction } from "./db.js";
import { WARM_SLICE_MS, type WarmSlicer } from "./apiRequestsInFlight.js";
import { warmGroupDailyPct, warmGroupMemberDailyValues } from "./dailyPctSeries.js";
import { warmDashboardAccountRows } from "./dashboardAccounts.js";
import { cachedFlowsIncome } from "./flowsOverview.js";
import { warmFlowsExpenseLines } from "./flowsMortgageCarrying.js";
import { warmNetWorthAllTimeHigh } from "./netWorthAllTimeHigh.js";
import { rentabilidadGroupSlugs } from "./rentabilidadDailyWarm.js";
import type { TsUnit } from "./rates.js";

/**
 * What a home-page request reads, built in pieces before its synchronous builder runs. A cold
 * payload built in one go held the hosted demo's event loop up to 14 s, and its host restarts an
 * instance whose health check goes unanswered. The pieces are the cache warmer's own (each input
 * its own cached entry), so the builder then finds them and only assembles.
 *
 * A request awaits this only when its payload is not cached ({@link buildRequestInputsUnlessCached}).
 *
 * - `flows`: the expense and income lines.
 * - `daily`: every group member's daily values, and the net worth's all-time high.
 * - `rows`: the dashboard account rows and the monthly rows behind them.
 * - `pct`: the groups' daily returns (on `daily`).
 */
export type RequestInputSet = "flows" | "daily" | "rows" | "pct";

/** The order they are built in: each reads only what an earlier one built. */
const INPUT_ORDER: readonly RequestInputSet[] = ["flows", "daily", "rows", "pct"];

/** Everything the home bundle reads. */
export const HOME_BUNDLE_INPUTS: readonly RequestInputSet[] = INPUT_ORDER;

/**
 * The home page's own group (its Rentabilidad table, benchmark row and detalle): its requests build
 * their inputs in pieces. Another group's page reads its own members only, a much shorter build.
 */
export const HOME_GROUP_SLUG = "net_worth";

/**
 * How long the rounds over the inputs go on while changes keep dropping them; the builder then
 * builds what is left in one go. A round only builds what was dropped since the last one. On the
 * demo a visitor's wake drops them for about a minute, source after source.
 */
const MAX_ROUNDS_MS = 90_000;

/**
 * Gives the event loop back for one macrotask whenever the work has held it {@link WARM_SLICE_MS}.
 * Unlike `warmSlicer` it never waits for the API to go quiet: a request is waiting for this work.
 */
function requestSlicer(): WarmSlicer {
  let since = performance.now();
  const due = () => performance.now() - since >= WARM_SLICE_MS;
  const slicer = async () => {
    if (!due()) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
    since = performance.now();
  };
  return Object.assign(slicer, { due });
}

async function buildSet(set: RequestInputSet, unit: TsUnit, slicer: WarmSlicer): Promise<void> {
  switch (set) {
    case "flows":
      await warmFlowsExpenseLines(slicer);
      cachedFlowsIncome();
      break;
    case "daily":
      await warmGroupMemberDailyValues(rentabilidadGroupSlugs(), unit, slicer);
      await warmNetWorthAllTimeHigh(unit, slicer);
      break;
    case "rows":
      await warmDashboardAccountRows(unit, slicer);
      break;
    case "pct":
      await warmGroupDailyPct(rentabilidadGroupSlugs(), unit, slicer);
      break;
  }
  await slicer();
}

/** One build per set, unit and price mode at a time: requests arriving together share it. */
const inFlight = new Map<string, Promise<void>>();

function buildSetOnce(set: RequestInputSet, unit: TsUnit): Promise<void> {
  const key = `${set}|${unit}|${cacheKeyVariantSuffix() ?? ""}`;
  const running = inFlight.get(key);
  if (running) return running;
  const p = buildSet(set, unit, requestSlicer()).finally(() => inFlight.delete(key));
  inFlight.set(key, p);
  return p;
}

/**
 * Builds `sets` in `unit` in pieces, again when a change landed in a gap (for {@link MAX_ROUNDS_MS}
 * at most). Resolves in a turn of its own with the inputs cached, so the caller's builder must run
 * before it awaits anything else. Inside a transaction nothing is cached (a demo fix review builds
 * the bundle on rows it rolls back), so there is nothing to prepare: the builder builds in one go.
 */
export async function buildRequestInputs(sets: readonly RequestInputSet[], unit: TsUnit): Promise<void> {
  if (dbInTransaction()) return;
  const until = performance.now() + MAX_ROUNDS_MS;
  for (;;) {
    const before = cacheEpoch();
    for (const set of INPUT_ORDER) if (sets.includes(set)) await buildSetOnce(set, unit);
    await builderTurn();
    ensureCacheFresh();
    if (cacheEpoch() === before || performance.now() >= until) return;
  }
}

let lastTurn: Promise<void> = Promise.resolve();

/**
 * One request at a time, a turn of the event loop apart: requests that shared a build all resume at
 * its end, and their synchronous builders would otherwise run back to back in one stretch.
 */
function builderTurn(): Promise<void> {
  lastTurn = lastTurn.then(() => new Promise<void>((resolve) => setImmediate(resolve)));
  return lastTurn;
}

/** {@link buildRequestInputs} for a payload cached under `payloadKey`: nothing to do when it is already cached. */
export async function buildRequestInputsUnlessCached(
  payloadKey: string,
  sets: readonly RequestInputSet[],
  unit: TsUnit
): Promise<void> {
  if (peekAggregationCached(payloadKey) !== undefined) return;
  await buildRequestInputs(sets, unit);
}
