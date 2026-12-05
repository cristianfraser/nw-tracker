import { getHeapStatistics } from "node:v8";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { ensureCacheFresh, setAggregationInvalidationListener, type CacheDropReport } from "./cacheRegistry.js";
import { warmSlicer, whenNoApiRequestsInFlight } from "./apiRequestsInFlight.js";
import { chileCalendarAddDays, chileCalendarTodayYmd, dateAtTimeZoneWallClock } from "./chileDate.js";
import { serverConfig } from "./config.js";
import { ScheduledJob, nextAlignedMs } from "./schedulerKernel.js";
import { buildDashboardPageBundle } from "./dashboardPageBundle.js";
import { warmDashboardAccountRows } from "./dashboardAccounts.js";
import { buildFlowsOverviewPayload, cachedFlowsIncome } from "./flowsOverview.js";
import { warmFlowsExpenseLines } from "./flowsMortgageCarrying.js";
import { warmNetWorthAllTimeHigh } from "./netWorthAllTimeHigh.js";
import { getDashboardOverviewDaily } from "./dashboardOverviewDaily.js";
import { rentabilidadGroupSlugs, warmRentabilidadDailySeries } from "./rentabilidadDailyWarm.js";
import { groupDailyPctPoints } from "./dailyPctSeries.js";
import { warmVisitedPages, type VisitedWarmPlan } from "./visitedPagesWarm.js";
import { warmedDisplayUnits } from "./displayUnits.js";
import { cachedSidebarNavPayload } from "./sidebarNavChartBuckets.js";

/** The home net-worth chart's default Rango (3y) in days, as the client asks for it (timeRange.ts). */
const HOME_OVERVIEW_DEFAULT_DAYS = 1096;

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
const CHANGE_LOG_POLL_MS = 60_000;
/** Warm at 00:05 Chile — clear of midnight and of the 23:55 crypto-EOD sync window. */
const MIDNIGHT_WARM_MINUTE = 5;

let started = false;
let warming = false;
let rewarmQueued = false;
/** Delay for the queued rewarm: the shortest asked for while the warm ran. */
let rewarmQueuedDelayMs = INVALIDATION_DEBOUNCE_MS;
let debounceTimer: ReturnType<typeof setTimeout> | null = null;

/** The V8 heap in use, in MB — the figure to read when a small instance dies of «heap out of memory». */
function heapMb(): number {
  return Math.round(process.memoryUsage().heapUsed / 1_048_576);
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
  /** Each step's synchronous build time (ms) — how long it held the event loop in one go. */
  stepSyncMs: Map<string, number>;
  /** The event loop's delay over the whole warm: what a request arriving mid-warm waited at worst. */
  loopDelayMaxMs: number;
  loopDelayP99Ms: number;
};

/**
 * The warm's per-step record: the synchronous part of each step's build (a slicer step's
 * stretches are bounded by `WARM_SLICE_MS` and not counted), summed per label.
 */
class WarmSteps {
  readonly syncMs = new Map<string, number>();
  note(label: string, ms: number): void {
    this.syncMs.set(label, (this.syncMs.get(label) ?? 0) + ms);
  }
}

/** The `top` steps that held the loop longest, «label ms» each. */
function describeLongestSteps(syncMs: ReadonlyMap<string, number>, top: number): string {
  return [...syncMs]
    .sort((a, b) => b[1] - a[1])
    .slice(0, top)
    .map(([label, ms]) => `${label} ${ms.toFixed(0)}`)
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
  const piece = <T>(label: string, fn: () => T) => warmPiece(label, fn, steps);
  await whenNoApiRequestsInFlight();
  const t0 = performance.now();
  const units = warmedDisplayUnits();
  // The sidebar first: every page's frame waits on it, and it reads no price, so a tick never
  // drops it — only a data change does, and then it must not wait behind the bundles.
  await piece("sidebar", () => cachedSidebarNavPayload());
  for (const unit of units) {
    // The bundle's inputs first, each its own entry, so its build finds them cached: the account
    // rows step by step, the groups' daily returns the nav cards compound their period % from,
    // and the net worth's all-time high.
    await whenNoApiRequestsInFlight();
    await warmDashboardAccountRows(unit, warmSlicer());
    for (const slug of rentabilidadGroupSlugs()) await piece(`group_pct:${unit}`, () => groupDailyPctPoints(slug, unit));
    await whenNoApiRequestsInFlight();
    await warmNetWorthAllTimeHigh(unit, warmSlicer());
    await piece(`bundle:${unit}`, () => buildDashboardPageBundle(unit));
  }
  // The net-worth chart's default view (Diario, Rango 3y = 1096 days): a first visit's chart
  // waits on it, and its first build takes seconds.
  for (const unit of units) await piece(`overview_daily:${unit}`, () => getDashboardOverviewDaily(unit, HOME_OVERVIEW_DEFAULT_DAYS));
  const tBundles = performance.now();
  // The home dashboard's flows section (Por cuota, month rows): its inputs first, the expense
  // lines in pieces.
  await warmFlowsExpenseLines(warmSlicer());
  await piece("flows_income", () => cachedFlowsIncome());
  for (const unit of units) await piece(`flows_overview:${unit}`, () => buildFlowsOverviewPayload(unit, "split", null));
  // The pages actually opened, most visited first (usage log).
  const tVisited = performance.now();
  const visitedPages = await warmVisitedPages(opts.visitedPlan);
  const tRentabilidad = performance.now();
  const rentabilidadScopes = await warmRentabilidadDailySeries();
  loopDelay.disable();
  return {
    dashboardMs: tBundles - t0,
    visitedPages,
    visitedMs: tRentabilidad - tVisited,
    rentabilidadScopes,
    rentabilidadMs: performance.now() - tRentabilidad,
    stepSyncMs: steps.syncMs,
    loopDelayMaxMs: loopDelay.max / 1e6,
    loopDelayP99Ms: loopDelay.percentile(99) / 1e6,
  };
}

/**
 * One piece of the warm: once no API request is in flight (after one macrotask at least), `fn`,
 * its synchronous part timed under `label`.
 */
async function warmPiece<T>(label: string, fn: () => T, steps: WarmSteps): Promise<Awaited<T>> {
  await whenNoApiRequestsInFlight();
  const t = performance.now();
  const result = fn();
  steps.note(label, performance.now() - t);
  return await result;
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
        `heap ${heapMb()} MB used of ${heapLimitMb()} MB; ` +
        `loop delay max ${r.loopDelayMaxMs.toFixed(0)}ms p99 ${r.loopDelayP99Ms.toFixed(0)}ms; ` +
        `longest steps (sync ms): ${describeLongestSteps(r.stepSyncMs, 5)}`
    );
  } catch (e) {
    console.error(`cache-warm: failed (${reason}) — ${e instanceof Error ? e.message : e}`);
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

/** Debounced: repeated invalidations (e.g. a merge import) coalesce into one rebuild. */
function scheduleWarm(reason: string, delayMs = INVALIDATION_DEBOUNCE_MS): void {
  if (debounceTimer != null) clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => {
    debounceTimer = null;
    void runWarm(reason, delayMs);
  }, delayMs);
  debounceTimer.unref?.();
}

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
    scheduleWarm("invalidation");
  });
  midnightJob.start();
  changeLogJob.start();

  scheduleWarm("boot", BOOT_DELAY_MS);
}

