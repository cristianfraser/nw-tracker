/**
 * I5 (docs/invariants.md): the cache canary. A cached payload that a missing invalidation left
 * stale (a cache family the change log does not drop, a history-tier memo with a wrong trim rule,
 * a mark-store day kept past its change) shows as a past figure the warm server holds that a build
 * with nothing cached does not give.
 *
 * Once a Chile day, late (before the day rollover drops what bakes in «today», so the caches have
 * lived a whole day of writes), for one display unit (rotating by day): the server reads the past
 * part of the payloads as it serves them — through their cached getters, so a payload a live tick
 * dropped is rebuilt on top of what survives every tick (the history tier, the mark store), which
 * is what the canary tests —, snapshots the database, and a child process
 * (`scripts/cache-canary.ts`) builds the same payloads cold on that snapshot; the two are compared
 * figure by figure. Compared: the home bundle's monthly net-worth overview and the
 * Inversiones class P/L combo before the current month, and the home overview-daily window before
 * today (`canarySnapshotOf`). Live quotes and today's rates enter none of them.
 *
 * A night is inconclusive (no verdict) when the server has been up less than
 * {@link CACHE_CANARY_MIN_UPTIME_MS} (its caches are a cold build too: agreeing would prove
 * nothing), the change log moved while the snapshot was taken, or the child's day or log head
 * differs: the two sides would not describe the same state. A verdict says whether each payload was
 * served from the cache or rebuilt on top of it. A conclusive night is logged; it notifies only once
 * {@link CACHE_CANARY_NOTIFIES} is on (key `cache-canary:<unit>`, one read decides, an agreeing
 * night resolves it), which waits for clean nights on the home server.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { insertAppMessage, resolveAppMessages, hasOpenAppMessage } from "./appMessages.js";
import { peekAggregationCached } from "./cacheRegistry.js";
import { cacheKeyDailyOverview, cacheKeyDashboardPageBundle } from "./cacheFamilies.js";
import { HOME_OVERVIEW_DAILY_DAYS } from "./dashboardOverviewDaily.js";
import { chileCalendarAddDays, chileCalendarTodayYmd, chileWallClockAt, dateAtTimeZoneWallClock } from "./chileDate.js";
import { deploymentProfile, serverConfig } from "./config.js";
import { createDbSnapshot } from "./dbSnapshot.js";
import { warmedDisplayUnits } from "./displayUnits.js";
import { changeLogHeadId } from "./markInputChanges.js";
import { zeroCloseEps } from "./perfKernel.js";
import { ScheduledJob } from "./schedulerKernel.js";
import { reportCheckCompleted, reportCheckFailed } from "./checkFailures.js";
import type { TsUnit } from "./valuationTimeseries.js";

/** Whether a conclusive difference notifies; off until the home server shows clean nights. */
export const CACHE_CANARY_NOTIFIES = false;

/** A server up less than this has caches no older than a cold build: the night is inconclusive. */
export const CACHE_CANARY_MIN_UPTIME_MS = 3 * 60 * 60_000;

/** Every past figure compared, keyed `payload|date|field`. */
export type CanarySnapshot = Record<string, number | null>;

export type CanaryDifference = { key: string; warm: number | null | undefined; cold: number | null | undefined };

type Point = { as_of_date: unknown } & Record<string, unknown>;

function pointsOf(v: unknown, what: string): Point[] {
  if (!Array.isArray(v)) throw new Error(`cache canary: ${what} is not a list of points`);
  return v as Point[];
}

function addPoints(out: CanarySnapshot, payload: string, points: readonly Point[], before: string): void {
  for (const p of points) {
    const date = String(p.as_of_date);
    if (date >= before) continue;
    for (const [field, v] of Object.entries(p)) {
      if (field === "as_of_date") continue;
      if (v == null) out[`${payload}|${date}|${field}`] = null;
      else if (typeof v === "number") {
        if (!Number.isFinite(v)) throw new Error(`cache canary: ${payload} ${field} on ${date} is ${v}`);
        out[`${payload}|${date}|${field}`] = v;
      }
    }
  }
}

/**
 * The compared past figures of a home bundle and an overview-daily payload: monthly points dated
 * before the current month's first day, daily points before today. Pure.
 */
export function canarySnapshotOf(
  bundle: { ts: { overview: { points: unknown } }; inversionesPerf: { points: unknown } },
  daily: { points: unknown },
  today: string
): CanarySnapshot {
  const monthStart = `${today.slice(0, 7)}-01`;
  const out: CanarySnapshot = {};
  addPoints(out, "overview", pointsOf(bundle.ts.overview.points, "the monthly overview"), monthStart);
  addPoints(out, "inversiones_perf", pointsOf(bundle.inversionesPerf.points, "the Inversiones combo"), monthStart);
  addPoints(out, "overview_daily", pointsOf(daily.points, "the daily overview"), today);
  return out;
}

/** A field holding a fraction (a %), compared at 1e-9; money at two of the unit's coins. */
function isFraction(key: string): boolean {
  return /(^|_)pct(_|$)/.test(key.slice(key.lastIndexOf("|") + 1));
}

/** Every figure the two sides do not share or do not agree on, in key order. Pure. */
export function compareCanarySnapshots(unit: TsUnit, warm: CanarySnapshot, cold: CanarySnapshot): CanaryDifference[] {
  const money = 2 * zeroCloseEps(unit);
  const keys = [...new Set([...Object.keys(warm), ...Object.keys(cold)])].sort();
  const out: CanaryDifference[] = [];
  for (const key of keys) {
    const w = warm[key];
    const c = cold[key];
    const same =
      typeof w === "number" && typeof c === "number" ? Math.abs(w - c) <= (isFraction(key) ? 1e-9 : money) : w === c;
    if (!same) out.push({ key, warm: w, cold: c });
  }
  return out;
}

/** The unit a Chile day checks: the warmed units in turn, by day number. */
export function canaryUnitForDay(today: string, units: readonly string[] = warmedDisplayUnits()): TsUnit {
  if (units.length === 0) throw new Error("cache canary: no warmed display unit");
  const day = Math.floor(Date.parse(`${today}T00:00:00Z`) / 86_400_000);
  const unit = units[day % units.length];
  if (unit == null) throw new Error(`cache canary: no unit for ${today}`);
  return unit;
}

/** Whether each payload was in the cache when read (else rebuilt on top of what survives). */
export type CanaryCacheState = { bundle: boolean; daily: boolean };

/**
 * The payloads as the server serves them for `unit` (cached, or rebuilt on a miss), past part only,
 * and whether each was cached. In the child, with nothing cached, this is the cold build.
 */
export async function servedCanarySnapshot(unit: TsUnit, today: string): Promise<{ snapshot: CanarySnapshot; cached: CanaryCacheState }> {
  const cached = {
    bundle: peekAggregationCached(cacheKeyDashboardPageBundle(unit)) != null,
    daily: peekAggregationCached(cacheKeyDailyOverview(unit, HOME_OVERVIEW_DAILY_DAYS)) != null,
  };
  const { buildDashboardPageBundle } = await import("./dashboardPageBundle.js");
  const { getDashboardOverviewDaily } = await import("./dashboardOverviewDaily.js");
  const bundle = await buildDashboardPageBundle(unit);
  return { snapshot: canarySnapshotOf(bundle, getDashboardOverviewDaily(unit, HOME_OVERVIEW_DAILY_DAYS), today), cached };
}

/** What the child prints on its last line. */
export type CanaryChildResult = { today: string; head: number; snapshot: CanarySnapshot };

export type CanaryVerdict =
  | { status: "inconclusive"; unit: TsUnit; reason: string }
  | {
      status: "ok" | "mismatch";
      unit: TsUnit;
      compared: number;
      differences: CanaryDifference[];
      cached: CanaryCacheState;
      uptime_hours: number;
    };

const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
/** The canary's own folder: never the snapshots' (their retention), never `cfraser/` (uploaded nightly). */
export const CACHE_CANARY_DIR = path.join(serverDir, "data", "cache-canary");
const CHILD_TIMEOUT_MS = 20 * 60_000;

let child: ReturnType<typeof spawn> | null = null;

/** Kills a running child (shutdown). */
export function stopCacheCanaryChild(): void {
  child?.kill("SIGTERM");
}

function tsxBinary(): string {
  const candidates = [path.join(serverDir, "..", "node_modules", ".bin", "tsx"), path.join(serverDir, "node_modules", ".bin", "tsx")];
  const found = candidates.find((p) => fs.existsSync(p));
  if (!found) throw new Error(`cache canary: tsx not found (looked in ${candidates.join(", ")})`);
  return found;
}

function runChild(dbPath: string, unit: TsUnit, today: string, outPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const proc = spawn(
      tsxBinary(),
      [path.join(serverDir, "scripts", "cache-canary.ts"), `--unit=${unit}`, `--today=${today}`, `--out=${outPath}`],
      {
        cwd: serverDir,
        // The child is a script, not a second server: no schedulers, no demo profile.
        env: { ...process.env, NW_TRACKER_TEST_DB: dbPath, BACKGROUND_JOBS_ENABLED: "0", DEMO_MODE: "0" },
        stdio: ["ignore", "ignore", "pipe"],
      }
    );
    child = proc;
    let stderr = "";
    proc.stderr?.on("data", (b: Buffer) => {
      stderr = (stderr + b.toString("utf8")).slice(-4000);
    });
    const timer = setTimeout(() => proc.kill("SIGTERM"), CHILD_TIMEOUT_MS);
    proc.on("error", (e) => {
      clearTimeout(timer);
      child = null;
      reject(e);
    });
    proc.on("close", (code, signal) => {
      clearTimeout(timer);
      child = null;
      if (code === 0) resolve();
      else reject(new Error(`the child exited ${code ?? signal}: ${stderr.trim().split("\n").slice(-5).join(" / ")}`));
    });
  });
}

function emptyCanaryDir(): void {
  fs.rmSync(CACHE_CANARY_DIR, { recursive: true, force: true });
  fs.mkdirSync(CACHE_CANARY_DIR, { recursive: true });
}

/** One night's canary for `unit`: served side, snapshot, cold child, comparison. Throws on a failure. */
export async function runCacheCanary(
  unit: TsUnit,
  today: string = chileCalendarTodayYmd(),
  uptimeMs: number = process.uptime() * 1000
): Promise<CanaryVerdict> {
  const uptime_hours = Math.round((uptimeMs / 3_600_000) * 10) / 10;
  if (uptimeMs < CACHE_CANARY_MIN_UPTIME_MS) {
    return { status: "inconclusive", unit, reason: `the server has been up ${uptime_hours} h: its caches are a cold build too` };
  }
  const head = changeLogHeadId();
  const served = await servedCanarySnapshot(unit, today);
  emptyCanaryDir();
  try {
    const snap = await createDbSnapshot({ destDir: CACHE_CANARY_DIR, label: `cache-canary-${unit}` });
    if (changeLogHeadId() !== head) return { status: "inconclusive", unit, reason: "the change log moved while the snapshot was taken" };
    const outPath = path.join(CACHE_CANARY_DIR, "cold.json");
    await runChild(snap.path, unit, today, outPath);
    const cold = JSON.parse(fs.readFileSync(outPath, "utf8")) as CanaryChildResult; // json-ok: written by our own child just now
    if (cold.today !== today) return { status: "inconclusive", unit, reason: `the child built on ${cold.today}` };
    if (cold.head !== head) return { status: "inconclusive", unit, reason: `the snapshot's log head is ${cold.head}, not ${head}` };
    const differences = compareCanarySnapshots(unit, served.snapshot, cold.snapshot);
    const compared = new Set([...Object.keys(served.snapshot), ...Object.keys(cold.snapshot)]).size;
    return { status: differences.length === 0 ? "ok" : "mismatch", unit, compared, differences, cached: served.cached, uptime_hours };
  } finally {
    fs.rmSync(CACHE_CANARY_DIR, { recursive: true, force: true });
  }
}

export const cacheCanaryConditionKey = (unit: string): string => `cache-canary:${unit}`;

function describe(d: CanaryDifference): string {
  const f = (v: number | null | undefined) => (v === undefined ? "absent" : v === null ? "null" : String(v));
  return `${d.key} cached ${f(d.warm)} vs cold ${f(d.cold)}`;
}

/** Logs a verdict and, once {@link CACHE_CANARY_NOTIFIES}, settles its condition. */
export function settleCacheCanary(v: CanaryVerdict, notifies = CACHE_CANARY_NOTIFIES): void {
  if (v.status === "inconclusive") {
    insertAppMessage("log", "Cache canary: inconclusive", `${v.unit.toUpperCase()}: ${v.reason}.`);
    return;
  }
  const key = cacheCanaryConditionKey(v.unit);
  const state =
    ` (server up ${v.uptime_hours} h; home bundle ${v.cached.bundle ? "cached" : "rebuilt"}, ` +
    `daily overview ${v.cached.daily ? "cached" : "rebuilt"})`;
  if (v.status === "ok") {
    insertAppMessage("log", "Cache canary: cached payloads agree", `${v.unit.toUpperCase()}: ${v.compared} past figures equal a cold build${state}.`);
    if (notifies) resolveAppMessages(key);
    return;
  }
  const body =
    `In ${v.unit.toUpperCase()}, ${v.differences.length} of ${v.compared} past figures the server holds cached differ ` +
    `from a build with nothing cached; first: ${v.differences.slice(0, 5).map(describe).join("; ")}. ` +
    `A cache missed an invalidation${state}.`;
  if (notifies && !hasOpenAppMessage(key)) insertAppMessage("notification", "Cached figures differ from a fresh build", body, { conditionKey: key });
  else insertAppMessage("log", "Cache canary: cached payloads differ", body);
}

/** The canary's Chile wall-clock slot: late, so the caches have lived the day, before the rollover. */
export const CACHE_CANARY_HOUR_CHILE = 23;
export const CACHE_CANARY_MINUTE_CHILE = 20;

/** The next canary slot strictly after `nowMs` (at least a minute ahead). */
export function nextCacheCanaryMs(nowMs: number): number {
  const today = chileWallClockAt(new Date(nowMs)).ymd;
  for (const day of [today, chileCalendarAddDays(today, 1), chileCalendarAddDays(today, 2)]) {
    const at = dateAtTimeZoneWallClock(day, CACHE_CANARY_HOUR_CHILE, CACHE_CANARY_MINUTE_CHILE, "America/Santiago").getTime();
    if (at >= nowMs + 60_000) return at;
  }
  throw new Error("cache canary: no slot in the next two days");
}

/**
 * One night's canary as the job runs it: the verdict settled and logged. A canary that could not
 * run is a log and the condition `check-failed:cache-canary`; the next night that runs to a verdict
 * (any, inconclusive included) ends it.
 */
export async function runCacheCanaryNight(
  today: string = chileCalendarTodayYmd(),
  run: (unit: TsUnit, today: string) => Promise<CanaryVerdict> = runCacheCanary
): Promise<"ok" | "failed"> {
  const unit = canaryUnitForDay(today);
  let v: CanaryVerdict;
  try {
    v = await run(unit, today);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error(`cache-canary: ${unit} failed — ${msg}`);
    insertAppMessage("log", "Cache canary: could not run", `${unit.toUpperCase()}: ${msg}`);
    reportCheckFailed("cache-canary", null, e);
    return "failed";
  }
  reportCheckCompleted("cache-canary", null);
  settleCacheCanary(v);
  console.log(
    `cache-canary: ${unit} ${v.status}` +
      (v.status === "inconclusive" ? ` (${v.reason})` : ` — ${v.differences.length} of ${v.compared} figures differ`)
  );
  return "ok";
}

const canaryJob = new ScheduledJob({
  name: "cache-canary",
  // A canary that could not run is `check-failed:cache-canary`.
  failureCondition: "own",
  // It reads what the warm cached: off without the warm (and so under BACKGROUND_JOBS_ENABLED=0), never on the demo.
  enabled: () => serverConfig().cacheWarm && !deploymentProfile().demo,
  next: nextCacheCanaryMs,
  run: () => runCacheCanaryNight(),
});

export function startCacheCanaryJob(): void {
  if (canaryJob.isEnabled) return;
  canaryJob.start();
}
