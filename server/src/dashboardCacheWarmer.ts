import { storeConditionError } from "./runtimeErrors.js";
import { getHeapStatistics } from "node:v8";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { noteWorkEnded } from "./stallWork.js";
import { checkSeriesIdentity } from "./seriesIdentity.js";
import { checkPlIdentityOncePerDay } from "./plIdentity.js";
import { ensureCacheFresh, setAggregationInvalidationListener, type CacheDropReport } from "./cacheRegistry.js";
import { warmSlicer, whenNoApiRequestsInFlight, type WarmSlicer } from "./apiRequestsInFlight.js";
import { chileCalendarAddDays, chileCalendarTodayYmd, dateAtTimeZoneWallClock } from "./chileDate.js";
import { serverConfig } from "./config.js";
import { ScheduledJob, nextAlignedMs } from "./schedulerKernel.js";
import { raiseConditionOnceLogged, resolveAppMessagesLogged } from "./appMessages.js";
import { reportCheckCompleted, reportCheckFailed } from "./checkFailures.js";
import { buildDashboardPageBundle } from "./dashboardPageBundle.js";
import { warmDashboardAccountRows } from "./dashboardAccounts.js";
import { buildFlowsOverviewPayload, cachedFlowsIncome } from "./flowsOverview.js";
import { buildLatestMovementsOrder } from "./latestMovements.js";
import { LATEST_MOVEMENTS_ORDER_LOG_LIMIT, recordLatestMovementOrder } from "./latestMovementOrderLog.js";
import { warmFlowsExpenseLines } from "./flowsMortgageCarrying.js";
import { warmNetWorthAllTimeHigh } from "./netWorthAllTimeHigh.js";
import { getDashboardOverviewDaily, HOME_OVERVIEW_DAILY_DAYS } from "./dashboardOverviewDaily.js";
import { rentabilidadGroupSlugs, warmRentabilidadDailySeries } from "./rentabilidadDailyWarm.js";
import { warmGroupDailyPct, warmGroupMemberDailyValues } from "./dailyPctSeries.js";
import { warmVisitedPages, type VisitedWarmPlan } from "./visitedPagesWarm.js";
import { HOME_CURRENCY, warmedDisplayUnits } from "./displayUnits.js";
import { warmSidebarNavPayload } from "./sidebarNavChartBuckets.js";
import { deploymentProfile } from "./config.js";
import { outsideOffHoursMode, runInOffHoursMode, storedOffHoursPricesSetting } from "./offHoursPrices.js";
import { setSessionEdgeListener } from "./marketSessionEdges.js";
import { NYSE, isMarketSessionOpen } from "./marketSession.js";

/**
 * Proactive dashboard cache warmer: rebuilds the page-bundle aggregation caches, the pages the
 * usage log says are opened, most visited first (`visitedPagesWarm.ts`), then the full-history
 * daily series behind every Rentabilidad table (`rentabilidadDailyWarm.ts`), in the background so
 * interactive requests never pay a cold build.
 *
 * Triggers:
 * - server boot;
 * - just after Chile midnight (the aggregation cache clears on day rollover because entries
 *   bake in "today" — the warm build performs that clear + rebuild instead of the first
 *   morning request);
 * - debounced invalidations (panel edits, HTTP imports, market syncs, and another process's
 *   writes, which the change log reports — polled every minute so a CLI import is noticed without
 *   a request), so caches are warm again shortly after a write burst finishes.
 *
 * Not a live price change (2026-11-04): with Yahoo's stream a price moves every few seconds, and
 * rebuilding every page in both currencies each time built mostly what nobody was looking at.
 * A price change drops only the responses that read it (`cacheDependencies.ts`); the first
 * request that needs one rebuilds it on top of the cached history, and the stamp is published at
 * once (`liveQuotesStamp.ts`).
 *
 * Requests go first: each step starts only once no API request is in flight
 * (`apiRequestsInFlight.ts`). No step holds the event loop long (a host's health check must be
 * answered): the inputs of each payload are built first, each its own cached entry, with the loop
 * given back between them (`warmSlicer`), so the payload's own build finds them cached; a value
 * with no cached pieces is built in pieces through `warmAggregationInPieces` (`cacheRegistry.ts`).
 *
 * Env: `CACHE_WARM_ENABLED=0` disables (default on; `config.ts`).
 */

const BOOT_DELAY_MS = 2_000;
const INVALIDATION_DEBOUNCE_MS = 30_000;
/**
 * A change that kept the history tier (a metadata write: a category, a link, a label) drops only
 * page responses, which rebuild in seconds on the history they keep: warm them sooner. A burst of
 * such writes still coalesces (each restarts the wait).
 */
const LIGHT_DROP_DEBOUNCE_MS = 10_000;
const CHANGE_LOG_POLL_MS = 60_000;
/**
 * The slow lane's cadence (docs/off-hours-prices-plan.md Phase 4): outside the NYSE regular
 * session the mode not selected (off-hours prices on or off) is kept built this often, so a
 * switch finds its figures cached.
 */
const SLOW_LANE_INTERVAL_MS = 15 * 60_000;
/** Warm at 00:05 Chile — clear of midnight and of the 23:55 crypto-EOD sync window. */
const MIDNIGHT_WARM_MINUTE = 5;

let started = false;
let warming = false;
let rewarmQueued = false;
/** Delay for the queued rewarm: the shortest asked for while the warm ran. */
let rewarmQueuedDelayMs = INVALIDATION_DEBOUNCE_MS;
let debounceTimer: ReturnType<typeof setTimeout> | null = null;
/** The pending warm's wait and reason (meaningful while `debounceTimer` is set). */
let pendingDelayMs = 0;
let pendingReason = "";

/**
 * The process's memory, in MB: the V8 heap in use (the figure to read when a small instance dies
 * of «heap out of memory»), then what counts against the instance's limit beside it — the resident
 * total, and `external` (Buffers and other memory V8 tracks outside its heap; `arrayBuffers` is
 * part of it, e.g. the compressed bodies jsonResponse.ts keeps beside cached payloads).
 */
function describeMemory(): string {
  const m = process.memoryUsage();
  const mb = (bytes: number) => Math.round(bytes / 1_048_576);
  return (
    `heap ${mb(m.heapUsed)} MB used of ${heapLimitMb()} MB, ` +
    `rss ${mb(m.rss)} MB, external ${mb(m.external)} MB (array buffers ${mb(m.arrayBuffers)} MB)`
  );
}

/** V8's heap limit for this process (`--max-old-space-size`, or what V8 chose from the machine's memory). */
function heapLimitMb(): number {
  return Math.round(getHeapStatistics().heap_size_limit / 1_048_576);
}

export type DashboardCacheWarmTimings = {
  dashboardMs: number;
  visitedPages: number;
  visitedMs: number;
  rentabilidadScopes: number;
  rentabilidadMs: number;
  /** Per step label: its longest single hold of the event loop and the sum of its holds (ms). */
  stepSyncMs: Map<string, WarmStepHolds>;
  /** Per step label: the longest stall the watchdog saw while it ran (ms; only stalls ≥ 50 ms). */
  stepStallMs: Map<string, number>;
  /** The event loop's delay over the whole warm: what a request arriving mid-warm waited at worst. */
  loopDelayMaxMs: number;
  loopDelayP99Ms: number;
};

export type WarmStepHolds = { maxMs: number; totalMs: number };

const WATCHDOG_TICK_MS = 20;
/** A late tick shorter than this is ordinary scheduling noise, not a hold worth naming. */
const WATCHDOG_MIN_STALL_MS = 50;

/**
 * The warm's per-step record: every synchronous stretch a step held the event loop (a piece's
 * build; a sliced step's run between two yields), per label — the longest is what a request
 * arriving mid-warm waits behind.
 */
export class WarmSteps {
  readonly syncMs = new Map<string, WarmStepHolds>();
  /** The step started last: what a stall the watchdog sees is charged to (its async tail included). */
  current = "start";
  /** Per step label, the longest stall the watchdog saw while it was the current step (ms). */
  readonly stallMs = new Map<string, number>();
  private watchdog: ReturnType<typeof setInterval> | null = null;
  /**
   * Every `WATCHDOG_TICK_MS` a timer checks how late it fired: a late tick is a stretch the loop
   * was held, charged to the current step — the holds no piece times (an async step's work after
   * its first await, a sliced piece that overran, a garbage collection).
   */
  startWatchdog(): void {
    let expected = performance.now() + WATCHDOG_TICK_MS;
    this.watchdog = setInterval(() => {
      const now = performance.now();
      const late = now - expected;
      expected = now + WATCHDOG_TICK_MS;
      if (late >= WATCHDOG_MIN_STALL_MS) this.stallMs.set(this.current, Math.max(this.stallMs.get(this.current) ?? 0, late));
    }, WATCHDOG_TICK_MS);
    this.watchdog.unref?.();
  }
  stopWatchdog(): void {
    if (this.watchdog != null) clearInterval(this.watchdog);
    this.watchdog = null;
  }
  note(label: string, ms: number): void {
    noteWorkEnded(`warm ${label}`, performance.now() - ms);
    const h = this.syncMs.get(label);
    if (h) {
      h.maxMs = Math.max(h.maxMs, ms);
      h.totalMs += ms;
    } else this.syncMs.set(label, { maxMs: ms, totalMs: ms });
  }
  /**
   * A slicer whose stretches are noted under `label`: each run between two yields (a stretch
   * meant to stay under the slicer's budget; one piece longer than it is the warm's freeze).
   */
  slicer(label: string): WarmSlicer {
    this.current = label;
    const inner = warmSlicer();
    let since = performance.now();
    const sliced = async () => {
      if (!inner.due()) return;
      this.note(label, performance.now() - since);
      await inner();
      since = performance.now();
    };
    return Object.assign(sliced, { due: inner.due });
  }
  /** Once no API request is in flight, `fn`, its synchronous part noted under `label`. */
  async piece<T>(label: string, fn: () => T): Promise<Awaited<T>> {
    await whenNoApiRequestsInFlight();
    this.current = label;
    const t = performance.now();
    const result = fn();
    this.note(label, performance.now() - t);
    return await result;
  }
}

/** The `top` steps by the longest stall the watchdog charged them, «label ms» each («none»). */
function describeLongestStalls(stallMs: ReadonlyMap<string, number>, top: number): string {
  if (stallMs.size === 0) return "none";
  return [...stallMs]
    .sort((a, b) => b[1] - a[1])
    .slice(0, top)
    .map(([label, ms]) => `${label} ${ms.toFixed(0)}`)
    .join(", ");
}

/** The `top` steps by their longest single hold, «label max/total ms» each. */
function describeLongestSteps(syncMs: ReadonlyMap<string, WarmStepHolds>, top: number): string {
  return [...syncMs]
    .sort((a, b) => b[1].maxMs - a[1].maxMs)
    .slice(0, top)
    .map(([label, h]) => `${label} ${h.maxMs.toFixed(0)}/${h.totalMs.toFixed(0)}`)
    .join(", ");
}

/** One line per applied change: what it named and what it dropped (`cache-drop:` in the server log). */
export function describeCacheDrop(r: CacheDropReport): string {
  const dropped = [...r.dropped].sort((a, b) => b[1] - a[1]);
  const total = dropped.reduce((n, [, c]) => n + c, 0);
  const history = r.dropped.has("history")
    ? "dropped"
    : r.historyTrimmedFrom != null
      ? `trimmed from ${r.historyTrimmedFrom}`
      : "kept";
  const marks = r.markTables == null ? "log gap (everything)" : r.markTables.length > 0 ? `[${r.markTables.join(", ")}] accounts ${r.markAccounts}` : "none";
  return (
    `cache-drop: ${r.cause}; written [${r.writtenTables.join(", ")}]; marks ${marks}; history ${history}; ` +
    `dropped ${total}${dropped.length > 0 ? ` (${dropped.map(([f, c]) => `${f} ${c}`).join(", ")})` : ""}`
  );
}

/**
 * One warm: the page bundles, the home chart's default series and the flows section in every
 * warmed unit, the visited pages, the Rentabilidad daily series. Every step waits until no API
 * request is in flight: a page being opened builds what it needs itself (each step is a cache
 * lookup, so the warm then finds it built) instead of queueing behind the rest of the warm.
 */
export async function runDashboardCacheWarmSteps(
  opts: { visitedPlan?: VisitedWarmPlan } = {}
): Promise<DashboardCacheWarmTimings> {
  const loopDelay = monitorEventLoopDelay({ resolution: 10 });
  loopDelay.enable();
  const steps = new WarmSteps();
  steps.startWatchdog();
  try {
    return await warmStepsInOrder(steps, opts, loopDelay);
  } finally {
    loopDelay.disable();
    steps.stopWatchdog();
  }
}

async function warmStepsInOrder(
  steps: WarmSteps,
  opts: { visitedPlan?: VisitedWarmPlan },
  loopDelay: ReturnType<typeof monitorEventLoopDelay>
): Promise<DashboardCacheWarmTimings> {
  const piece = <T>(label: string, fn: () => T) => steps.piece(label, fn);
  await whenNoApiRequestsInFlight();
  const t0 = performance.now();
  const units = warmedDisplayUnits();
  // The sidebar first: every page's frame waits on it, and it reads no price, so a tick never
  // drops it — only a data change does, and then it must not wait behind the bundles. Its
  // inputs account by account, then the payload (`warmSidebarNavPayload`).
  await warmSidebarNavPayload(steps.slicer("sidebar"));
  // The expense lines in pieces, before anything that reads them whole: the home bundle's
  // «Upcoming», the property page's bills, the flows section below. Each card's inputs come first,
  // card by card (its billing detail, statements and superseded one-shot lines, which the card
  // pages, the card ledger and «Upcoming» read too), then the lines source by source.
  await warmFlowsExpenseLines(steps.slicer("flows_lines"));
  // The flows section's inputs (the income lines), on the lines warmed above.
  await piece("flows_income", () => cachedFlowsIncome());
  for (const unit of units) {
    // The bundle's inputs first, each its own entry, so its build finds them cached: every
    // member's daily values (account by account, a chunk of days at a time), the account rows step
    // by step, the groups' daily returns the nav cards compound their period % from, and the net
    // worth's all-time high.
    await whenNoApiRequestsInFlight();
    await warmGroupMemberDailyValues(rentabilidadGroupSlugs(), unit, steps.slicer(`daily_values:${unit}`));
    await whenNoApiRequestsInFlight();
    await warmDashboardAccountRows(unit, steps.slicer(`account_rows:${unit}`));
    await whenNoApiRequestsInFlight();
    await warmGroupDailyPct(rentabilidadGroupSlugs(), unit, steps.slicer(`group_pct:${unit}`));
    await whenNoApiRequestsInFlight();
    await warmNetWorthAllTimeHigh(unit, steps.slicer(`ath:${unit}`));
    // The home currency's flows overview, on the inputs warmed above: the bundle's «Upcoming»
    // reads it (the salary expected this month), and building it there would hold the loop in one go.
    if (unit === HOME_CURRENCY) await piece(`flows_overview:${unit}`, () => buildFlowsOverviewPayload(unit, "split", null));
    await piece(`bundle:${unit}`, () => buildDashboardPageBundle(unit));
  }
  // The net-worth chart's default view (Diario, Rango 3y = 1096 days): a first visit's chart
  // waits on it, and its first build takes seconds.
  for (const unit of units) await piece(`overview_daily:${unit}`, () => getDashboardOverviewDaily(unit, HOME_OVERVIEW_DAILY_DAYS));
  const tBundles = performance.now();
  // The order the home «Últimos movimientos» is served in, recorded for the order log.
  await piece("latest_movements_order", () => recordLatestMovementOrder("warm", buildLatestMovementsOrder(LATEST_MOVEMENTS_ORDER_LOG_LIMIT)));
  for (const unit of units) await piece(`flows_overview:${unit}`, () => buildFlowsOverviewPayload(unit, "split", null));
  // The pages actually opened, most visited first (usage log).
  const tVisited = performance.now();
  const visitedPages = await warmVisitedPages(opts.visitedPlan, steps);
  const tRentabilidad = performance.now();
  steps.current = "rentabilidad_daily";
  const rentabilidadScopes = await warmRentabilidadDailySeries();
  return {
    dashboardMs: tBundles - t0,
    visitedPages,
    visitedMs: tRentabilidad - tVisited,
    rentabilidadScopes,
    rentabilidadMs: performance.now() - tRentabilidad,
    stepSyncMs: steps.syncMs,
    stepStallMs: steps.stallMs,
    loopDelayMaxMs: loopDelay.max / 1e6,
    loopDelayP99Ms: loopDelay.percentile(99) / 1e6,
  };
}

/**
 * I4 on what the warm just cached (`seriesIdentity.ts`): each warmed unit's monthly and daily
 * net-worth overviews at their shared past month-ends. A check that throws never fails the warm: it
 * is `check-failed:series-identity:<unit>`, and the unit's next check that completes ends it.
 */
export async function checkSeriesIdentityAfterWarm(check = checkSeriesIdentity): Promise<void> {
  for (const unit of warmedDisplayUnits()) {
    await whenNoApiRequestsInFlight();
    try {
      const v = await check(unit, HOME_OVERVIEW_DAILY_DAYS);
      reportCheckCompleted("series-identity", unit);
      if (v.differences.length > 0) {
        console.error(`cache-warm: series identity in ${unit}: ${v.differences.length} differing month-end line(s) of ${v.checked}`);
      }
    } catch (e) {
      console.error(`cache-warm: series identity check failed in ${unit} — ${e instanceof Error ? e.message : e}`);
      reportCheckFailed("series-identity", unit, e);
    }
  }
}

/**
 * I6 once per Chile day, after the day's first full warm (`plIdentity.ts`): every Rentabilidad
 * group's closed months, daily P/L summed against the monthly rows, in each warmed unit. A check
 * that throws never fails the warm: it is `check-failed:pl-identity:<unit>`, and the unit's next
 * check that completes ends it (a day already checked, null, is no run).
 */
export async function checkPlIdentityAfterWarm(check = checkPlIdentityOncePerDay): Promise<void> {
  for (const unit of warmedDisplayUnits()) {
    try {
      const v = await check(unit);
      if (v == null) continue;
      reportCheckCompleted("pl-identity", unit);
      if (v.differences.length > 0) {
        console.error(`cache-warm: P/L identity in ${unit}: ${v.differences.length} differing month(s) of ${v.checked}`);
      }
    } catch (e) {
      console.error(`cache-warm: P/L identity check failed in ${unit} — ${e instanceof Error ? e.message : e}`);
      reportCheckFailed("pl-identity", unit, e);
    }
  }
}

/** A warm that failed (the main warm from any trigger, or the slow lane); the next complete warm resolves it. */
export const CACHE_WARM_CONDITION_KEY = "cache-warm";
export const CACHE_WARM_FAILED_TITLE = "Dashboard cache warm failing";

export type WarmLane = "warm" | "slow-lane";

/** The lanes whose last run failed (in memory: a restart starts clean). */
const failingWarmLanes = new Set<WarmLane>();
/** A `cache-warm` notification may be open (from before this process, or raised since). */
let warmFailureMayBeOpen = true;

/**
 * Settles `cache-warm` after a lane's run: a failure raises it unless one is open; a complete run
 * clears its lane, and once no lane is failing the condition ends. Never throws.
 */
export function noteWarmLaneOutcome(lane: WarmLane, outcome: { ok: true } | { ok: false; reason: string; error: unknown }): void {
  if (outcome.ok) {
    failingWarmLanes.delete(lane);
    if (failingWarmLanes.size === 0 && warmFailureMayBeOpen && resolveAppMessagesLogged("cache-warm", CACHE_WARM_CONDITION_KEY)) {
      warmFailureMayBeOpen = false;
    }
    return;
  }
  failingWarmLanes.add(lane);
  // The hosted demo's logs are Render's, and nobody there can resolve a condition.
  if (deploymentProfile().demo) return;
  warmFailureMayBeOpen = true;
  const e = outcome.error;
  storeConditionError(CACHE_WARM_CONDITION_KEY, e);
  raiseConditionOnceLogged(
    "cache-warm",
    CACHE_WARM_CONDITION_KEY,
    CACHE_WARM_FAILED_TITLE,
    `The ${lane === "warm" ? "dashboard cache warm" : "cache warm's slow lane (the off-hours mode not selected)"} failed ` +
      `(${outcome.reason}): ${e instanceof Error ? `${e.name}: ${e.message}` : String(e)}\n` +
      `Pages build what they need on request meanwhile, more slowly. This notification stays open until a warm completes.`,
    { jobId: null }
  );
}

/** Tests: forget the failing lanes. */
export function resetWarmLaneStateForTest(): void {
  failingWarmLanes.clear();
  warmFailureMayBeOpen = true;
}

async function runWarm(reason: string, delayMs = INVALIDATION_DEBOUNCE_MS): Promise<void> {
  if (warming) {
    rewarmQueued = true;
    rewarmQueuedDelayMs = Math.min(rewarmQueuedDelayMs, delayMs);
    return;
  }
  warming = true;
  try {
    const r = await runDashboardCacheWarmSteps();
    console.log(
      `cache-warm: dashboard caches warmed (${reason}) in ${r.dashboardMs.toFixed(0)}ms; ` +
        `${r.visitedPages} visited page(s) in ${r.visitedMs.toFixed(0)}ms; ` +
        `${r.rentabilidadScopes} Rentabilidad daily series in ${r.rentabilidadMs.toFixed(0)}ms; ` +
        `${describeMemory()}; ` +
        `loop delay max ${r.loopDelayMaxMs.toFixed(0)}ms p99 ${r.loopDelayP99Ms.toFixed(0)}ms; ` +
        `longest holds (max/total ms): ${describeLongestSteps(r.stepSyncMs, 8)}; ` +
        `longest stalls: ${describeLongestStalls(r.stepStallMs, 5)}`
    );
    noteWarmLaneOutcome("warm", { ok: true });
    if (!deploymentProfile().demo) {
      await checkSeriesIdentityAfterWarm();
      await checkPlIdentityAfterWarm();
    }
  } catch (e) {
    console.error(`cache-warm: failed (${reason}) — ${e instanceof Error ? e.message : e}`);
    noteWarmLaneOutcome("warm", { ok: false, reason, error: e });
  } finally {
    warming = false;
    if (rewarmQueued) {
      rewarmQueued = false;
      const delay = rewarmQueuedDelayMs;
      rewarmQueuedDelayMs = INVALIDATION_DEBOUNCE_MS;
      scheduleWarm("rewarm-after-queued-invalidation", delay);
    }
  }
}

/** How often {@link whenCacheWarmIdle} looks (ms). */
const WARM_IDLE_POLL_MS = 1_000;

/**
 * Resolves once no warm runs or is scheduled, or after `maxWaitMs`: a write that can choose its
 * moment (a demo arrival) then does not drop the payloads a warm is still building.
 */
export async function whenCacheWarmIdle(maxWaitMs: number): Promise<void> {
  const until = performance.now() + maxWaitMs;
  while ((warming || debounceTimer != null) && performance.now() < until) {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, WARM_IDLE_POLL_MS).unref?.();
    });
  }
}

/** Debounced: repeated invalidations (e.g. a merge import) coalesce into one rebuild. */
function scheduleWarm(reason: string, delayMs = INVALIDATION_DEBOUNCE_MS): void {
  if (debounceTimer != null) {
    clearTimeout(debounceTimer);
    // A pending wait for a heavier change is never shortened by a lighter one after it.
    if (pendingDelayMs > delayMs) {
      delayMs = pendingDelayMs;
      reason = pendingReason;
    }
  }
  pendingDelayMs = delayMs;
  pendingReason = reason;
  // A drop the slow lane caused schedules this from inside its mode: the warm runs in the stored one.
  debounceTimer = setTimeout(() => {
    debounceTimer = null;
    void outsideOffHoursMode(() => runWarm(reason, delayMs));
  }, delayMs);
  debounceTimer.unref?.();
}

/**
 * The slow lane: the account rows and the home bundle of every warmed unit in the mode not
 * selected, built as a request in that mode would build them (`runInOffHoursMode`), so their
 * cache keys are that mode's. Their entries keep their live inputs, so a tick still drops them
 * and a switch then rebuilds cold (shown dimmed by the held payload). Skipped while the regular
 * session is open (both modes share their keys then) and while a warm runs. With the setting off,
 * an off-hours trade drops the entries of the setting-on copy that read it
 * (`writeStreamOffHoursQuotes`), so the next run rebuilds only those.
 */
async function runSlowLane(): Promise<void> {
  if (warming || isMarketSessionOpen(NYSE)) return;
  warming = true;
  const t0 = performance.now();
  const steps = new WarmSteps();
  try {
    const other = !storedOffHoursPricesSetting();
    await runInOffHoursMode(other, async () => {
      for (const unit of warmedDisplayUnits()) {
        await whenNoApiRequestsInFlight();
        await warmDashboardAccountRows(unit, steps.slicer(`slow_account_rows:${unit}`));
        await steps.piece(`slow_bundle:${unit}`, () => buildDashboardPageBundle(unit));
      }
    });
    console.log(
      `cache-warm: slow lane (off-hours prices ${other ? "on" : "off"}) in ${(performance.now() - t0).toFixed(0)}ms; ` +
        `longest holds (max/total ms): ${describeLongestSteps(steps.syncMs, 4)}`
    );
    noteWarmLaneOutcome("slow-lane", { ok: true });
  } catch (e) {
    console.error(`cache-warm: slow lane failed — ${e instanceof Error ? e.message : e}`);
    noteWarmLaneOutcome("slow-lane", { ok: false, reason: "every warmed unit", error: e });
  } finally {
    warming = false;
    if (rewarmQueued) {
      rewarmQueued = false;
      const delay = rewarmQueuedDelayMs;
      rewarmQueuedDelayMs = INVALIDATION_DEBOUNCE_MS;
      scheduleWarm("rewarm-after-queued-invalidation", delay);
    }
  }
}

const slowLaneJob = new ScheduledJob({
  name: "cache-warm:slow-lane",
  // Not on the demo: the setting is always off there, and its heap is tight.
  enabled: () => serverConfig().cacheWarm && !deploymentProfile().demo,
  next: (nowMs) => nextAlignedMs(nowMs, SLOW_LANE_INTERVAL_MS),
  run: async () => {
    await outsideOffHoursMode(() => runSlowLane());
    return "ok";
  },
});

/** The next 00:05 Chile, at least a minute ahead. */
function nextMidnightWarmAtMs(nowMs: number): number {
  const tomorrow = chileCalendarAddDays(chileCalendarTodayYmd(), 1);
  const at = dateAtTimeZoneWallClock(tomorrow, 0, MIDNIGHT_WARM_MINUTE, "America/Santiago");
  return Math.max(nowMs + 60_000, at.getTime());
}

const midnightJob = new ScheduledJob({
  name: "cache-warm:midnight",
  enabled: () => serverConfig().cacheWarm,
  next: nextMidnightWarmAtMs,
  run: async () => {
    await runWarm("chile-day-rollover");
    return "ok";
  },
});

/**
 * Another process wrote the DB (a CLI import): applying the change log drops what its writes
 * reached and notifies the listener below, which schedules the rebuild.
 */
const changeLogJob = new ScheduledJob({
  name: "cache-warm:change-log",
  enabled: () => serverConfig().cacheWarm,
  next: (nowMs) => nextAlignedMs(nowMs, CHANGE_LOG_POLL_MS),
  run: async () => {
    ensureCacheFresh();
    return "ok";
  },
});

export function startDashboardCacheWarmer(): void {
  if (!serverConfig().cacheWarm) {
    console.log("cache-warm: disabled (CACHE_WARM_ENABLED=0)");
    return;
  }
  if (started) return;
  started = true;

  setAggregationInvalidationListener((scope, report) => {
    if (report) console.log(describeCacheDrop(report));
    // A live price change is rebuilt on demand (see the header).
    if (scope === "live_tail") return;
    const light = report != null && report.cause === "change_log" && !report.dropped.has("history");
    scheduleWarm(light ? "invalidation (history kept)" : "invalidation", light ? LIGHT_DROP_DEBOUNCE_MS : INVALIDATION_DEBOUNCE_MS);
  });
  midnightJob.start();
  changeLogJob.start();
  slowLaneJob.start();
  // At a session edge with off-hours prices on, the selected variant's keys change: rebuild them.
  setSessionEdgeListener(() => scheduleWarm("market session edge", BOOT_DELAY_MS));

  scheduleWarm("boot", BOOT_DELAY_MS);
}

