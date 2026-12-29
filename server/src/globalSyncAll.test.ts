/**
 * The global sync orchestrator (`runGlobalSyncAll`) end to end, with every source's real code and
 * the network stubbed: one failing step never stops the later ones, the run always records its
 * log and saves the state, a dry run writes nothing, Banco Central's monthly series wait for day
 * 9, and Fintual's goals are asked of ingest, never of the site.
 *
 * The steps to run are named (`sources`), so the test does not depend on what the stale rule
 * would pick on the fixed clock. The sync's own files live in a temporary folder
 * (`NW_TRACKER_SYNC_FILES_DIR`), never under `server/data/`.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "./db.js";
import { runGlobalSyncAll } from "./globalSyncAll.js";
import { lastSyncRunAt } from "./syncRunLog.js";
import { setAggregationInvalidationListener } from "./cacheRegistry.js";
import { BCENTRAL_CREDENTIALS_CONDITION_KEY } from "./globalSyncAll.js";

/** 2030-01-16 (a Wednesday, far after any generated history) 20:00 Chile: the fx day has closed in New York, London's has not. */
const WED_EVENING = new Date("2030-01-16T23:00:00Z");

type Call = { url: string; method: string };
let calls: Call[] = [];
let routes: ((url: string, method: string, body: string, cookie: string) => Response | null)[] = [];

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/** A fetch that answers only what a test routes; anything else fails the test loudly (no network). */
function stubFetch(): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      calls.push({ url, method });
      const body = typeof init?.body === "string" ? init.body : "";
      const cookie = new Headers(init?.headers).get("cookie") ?? "";
      for (const r of routes) {
        const res = r(url, method, body, cookie);
        if (res) return res;
      }
      throw new Error(`globalSyncAll.test: unrouted request ${method} ${url}`);
    })
  );
}

function yahooChart(symbol: string, timestamps: number[], closes: number[]): Response {
  return json({
    chart: {
      result: [{ meta: { symbol, currency: "USD" }, timestamp: timestamps, indicators: { quote: [{ close: closes }] } }],
      error: null,
    },
  });
}

const sec = (iso: string) => Math.floor(new Date(iso).getTime() / 1000);
const FX_DAYS = ["2030-01-10", "2030-01-11", "2030-01-14", "2030-01-15", "2030-01-16"];

/** CLP=X prints at 17:00 New York on the day it labels; EURUSD=X bars open at 00:00 London. */
function yahooRoute(url: string): Response | null {
  if (!url.startsWith("https://query2.finance.yahoo.com/v8/finance/chart/")) return null;
  const symbol = decodeURIComponent(url.split("/chart/")[1]!.split("?")[0]!);
  if (symbol === "CLP=X") {
    return yahooChart(symbol, FX_DAYS.map((d) => sec(`${d}T22:00:00Z`)), FX_DAYS.map((_, i) => 950 + i));
  }
  if (symbol === "EURUSD=X") {
    return yahooChart(symbol, FX_DAYS.map((d) => sec(`${d}T00:00:00Z`)), FX_DAYS.map((_, i) => 1.1 + i / 1000));
  }
  return null;
}

/** The Superintendencia de Pensiones is down. */
function spDownRoute(url: string): Response | null {
  return url.includes("spensiones.cl") ? new Response("down", { status: 500 }) : null;
}

function syncLogBodiesSince(id: number): string[] {
  return (
    db.prepare(`SELECT body FROM app_messages WHERE id > ? AND kind = 'log' AND title = 'Sync' ORDER BY id`).all(id) as {
      body: string;
    }[]
  ).map((r) => r.body);
}

const maxId = (table: string) => (db.prepare(`SELECT COALESCE(MAX(id), 0) AS m FROM ${table}`).get() as { m: number }).m;

let filesDir = "";
let messagesBefore = 0;
let lastRunsBefore: { job: string; last_run_at: string }[] = [];
let fxDailyMaxBefore: string | null = null;
let fxRatesMaxBefore: string | null = null;
let invalidations: (string | undefined)[] = [];
let streakSourcesBefore: string[] = [];

/** A source's failure streak: failed attempts in a row, or null when it has none. */
const streakFailures = (source: string) =>
  (db.prepare(`SELECT failures FROM sync_source_failure_streaks WHERE source = ?`).get(source) as { failures: number } | undefined)
    ?.failures ?? null;

beforeAll(() => {
  messagesBefore = maxId("app_messages");
  streakSourcesBefore = (db.prepare(`SELECT source FROM sync_source_failure_streaks`).all() as { source: string }[]).map((r) => r.source);
  lastRunsBefore = db.prepare(`SELECT job, last_run_at FROM scheduled_job_last_runs`).all() as typeof lastRunsBefore;
  fxDailyMaxBefore = (db.prepare(`SELECT MAX(date) AS d FROM fx_daily`).get() as { d: string | null }).d;
  fxRatesMaxBefore = (
    db.prepare(`SELECT MAX(date) AS d FROM fx_rates WHERE base = 'eur' AND quote = 'usd'`).get() as { d: string | null }
  ).d;
});

beforeEach(() => {
  filesDir = fs.mkdtempSync(path.join(os.tmpdir(), "nw-sync-all-"));
  vi.stubEnv("NW_TRACKER_SYNC_FILES_DIR", filesDir);
  calls = [];
  routes = [];
  invalidations = [];
  setAggregationInvalidationListener((scope) => invalidations.push(scope));
  stubFetch();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(WED_EVENING);
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  setAggregationInvalidationListener(null);
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  fs.rmSync(filesDir, { recursive: true, force: true });
  // What the steps wrote: the fx rows after the fixture's newest day.
  if (fxDailyMaxBefore) db.prepare(`DELETE FROM fx_daily WHERE date > ?`).run(fxDailyMaxBefore);
  db.prepare(`DELETE FROM fx_daily_yahoo_rejected WHERE date > ?`).run(fxDailyMaxBefore ?? "9999");
  if (fxRatesMaxBefore) {
    db.prepare(`DELETE FROM fx_rates WHERE base = 'eur' AND quote = 'usd' AND date > ?`).run(fxRatesMaxBefore);
  }
});

afterAll(() => {
  db.prepare(`DELETE FROM app_messages WHERE id > ?`).run(messagesBefore);
  db.prepare(`DELETE FROM sync_source_failure_streaks WHERE source NOT IN (SELECT value FROM json_each(?))`).run(
    JSON.stringify(streakSourcesBefore)
  );
  db.prepare(`DELETE FROM scheduled_job_last_runs`).run();
  const restore = db.prepare(`INSERT INTO scheduled_job_last_runs (job, last_run_at) VALUES (?, ?)`);
  for (const r of lastRunsBefore) restore.run(r.job, r.last_run_at);
});

/** A last-run stamp no real run carries, so a test can tell whether its run was recorded. */
const SENTINEL_RUN_AT = "2000-01-01 00:00:00";
const setLastSyncRun = () =>
  db.prepare(
    `INSERT INTO scheduled_job_last_runs (job, last_run_at) VALUES ('global_sync', ?)
     ON CONFLICT (job) DO UPDATE SET last_run_at = excluded.last_run_at`
  ).run(SENTINEL_RUN_AT);

const readState = () => JSON.parse(fs.readFileSync(path.join(filesDir, ".global-sync-state.json"), "utf8"));

describe("runGlobalSyncAll: one failing source", () => {
  it("still runs the later steps, logs the failure, saves the state and drops the market caches", async () => {
    routes = [spDownRoute, yahooRoute];
    fs.writeFileSync(
      path.join(filesDir, ".global-sync-state.json"),
      JSON.stringify({ userForcedStale: ["afp_uno", "yahoo_fx_usd"] })
    );
    const logBefore = maxId("app_messages");

    const code = await runGlobalSyncAll({ sources: ["afp_uno", "yahoo_fx_usd", "fx_pairs"] });

    expect(code).toBe(1);
    // The steps after the failing one wrote their rows.
    expect(db.prepare(`SELECT clp_per_usd FROM fx_daily WHERE date = '2030-01-16'`).get()).toEqual({ clp_per_usd: 954 });
    expect(
      db.prepare(`SELECT mid FROM fx_rates WHERE base = 'eur' AND quote = 'usd' AND date = '2030-01-15'`).get()
    ).toEqual({ mid: 1.103 });
    // London's Jan 16 is still trading: its bar is not a close yet.
    expect(db.prepare(`SELECT 1 FROM fx_rates WHERE base = 'eur' AND quote = 'usd' AND date = '2030-01-16'`).get()).toBeUndefined();
    // The failure is in the run's log, under its step.
    const [body, ...more] = syncLogBodiesSince(logBefore);
    expect(more).toEqual([]);
    expect(body).toContain("AFP");
    expect(body).toContain("sp_afp: HTTP 500");
    // The state was saved: the source that failed keeps its forced run, the one that synced does not.
    const state = readState();
    expect(state.userForcedStale).toContain("afp_uno");
    expect(state.userForcedStale).not.toContain("yahoo_fx_usd");
    expect(state.afpUnoLastCheckedAt).toBeUndefined();
    // A step recorded a change: the market caches were dropped.
    expect(invalidations).toContain("historical");
  });

  it("a run whose every step fails still logs and saves the state", async () => {
    routes = [spDownRoute];
    const logBefore = maxId("app_messages");
    setLastSyncRun();

    const code = await runGlobalSyncAll({ sources: ["afp_uno"] });

    expect(code).toBe(1);
    expect(syncLogBodiesSince(logBefore)).toHaveLength(1);
    // The run itself is recorded apart from its log row (the sync panel's «last sync»).
    expect(lastSyncRunAt()! > SENTINEL_RUN_AT).toBe(true);
    expect(fs.existsSync(path.join(filesDir, ".global-sync-state.json"))).toBe(true);
    // No step recorded a change: no market-data notice.
    expect(invalidations).not.toContain("historical");
  });
});

describe("runGlobalSyncAll: the run itself is a source (`sync:all`)", () => {
  it("a run that throws outside its steps extends the run's streak; the next run ends it", async () => {
    db.prepare(`DELETE FROM sync_source_failure_streaks WHERE source = 'all'`).run();
    // An unreadable state file (a folder in its place) fails the run before any step.
    const statePath = path.join(filesDir, ".global-sync-state.json");
    fs.mkdirSync(statePath);
    const logBefore = maxId("app_messages");

    expect(await runGlobalSyncAll({ sources: [] })).toBe(1);
    expect(streakFailures("all")).toBe(1);
    expect(syncLogBodiesSince(logBefore).join("\n")).toContain("sync:all");

    fs.rmdirSync(statePath);
    expect(await runGlobalSyncAll({ sources: [] })).toBe(0);
    expect(streakFailures("all")).toBeNull();
  });

  it("a wrap-up part that throws does not keep the others from running, and fails the run", async () => {
    db.prepare(`DELETE FROM sync_source_failure_streaks WHERE source = 'afp_uno'`).run();
    routes = [spDownRoute];
    const logBefore = maxId("app_messages");
    // The state cannot be saved into a read-only folder.
    fs.chmodSync(filesDir, 0o555);
    try {
      await expect(runGlobalSyncAll({ sources: ["afp_uno"] })).rejects.toThrow(/state save/);
    } finally {
      fs.chmodSync(filesDir, 0o755);
    }
    // The run log and the source outcomes were written all the same.
    expect(syncLogBodiesSince(logBefore)).toHaveLength(1);
    expect(streakFailures("afp_uno")).toBe(1);
  });
});

describe("runGlobalSyncAll: Banco Central credentials", () => {
  const openCount = () =>
    (
      db
        .prepare(`SELECT COUNT(*) AS n FROM app_messages WHERE condition_key = ? AND resolved_at IS NULL`)
        .get(BCENTRAL_CREDENTIALS_CONDITION_KEY) as { n: number }
    ).n;

  beforeEach(() => {
    vi.stubEnv("NW_TRACKER_ROOT_DOTENV", "0");
  });
  afterEach(() => {
    db.prepare(`DELETE FROM app_messages WHERE condition_key = ?`).run(BCENTRAL_CREDENTIALS_CONDITION_KEY);
  });

  it("missing ones raise config:bcentral-credentials once; a run that finds them resolves it", async () => {
    vi.stubEnv("BCENTRAL_EMAIL", "");
    vi.stubEnv("BCENTRAL_PASSWORD", "");
    await runGlobalSyncAll({ sources: [] });
    await runGlobalSyncAll({ sources: [] });
    expect(openCount()).toBe(1);
    // A dry run raises and resolves nothing.
    vi.stubEnv("BCENTRAL_EMAIL", "vitest@example.invalid");
    vi.stubEnv("BCENTRAL_PASSWORD", "vitest");
    await runGlobalSyncAll({ dryRun: true, sources: [] });
    expect(openCount()).toBe(1);
    await runGlobalSyncAll({ sources: [] });
    expect(openCount()).toBe(0);
  });
});

describe("runGlobalSyncAll: dry run", () => {
  it("writes no row, no log and no state", async () => {
    routes = [yahooRoute];
    const logBefore = maxId("app_messages");
    setLastSyncRun();

    const code = await runGlobalSyncAll({ dryRun: true, sources: ["yahoo_fx_usd"] });

    expect(code).toBe(0);
    expect(calls.some((c) => c.url.includes("CLP%3DX") || c.url.includes("CLP=X"))).toBe(true);
    expect(db.prepare(`SELECT MAX(date) AS d FROM fx_daily`).get()).toEqual({ d: fxDailyMaxBefore });
    expect(syncLogBodiesSince(logBefore)).toEqual([]);
    expect(lastSyncRunAt()).toBe(SENTINEL_RUN_AT);
    expect(fs.existsSync(path.join(filesDir, ".global-sync-state.json"))).toBe(false);
    expect(invalidations).not.toContain("historical");
  });

  it("writes no currency-pair row either", async () => {
    routes = [yahooRoute];

    const code = await runGlobalSyncAll({ dryRun: true, sources: ["fx_pairs"] });

    expect(code).toBe(0);
    expect(
      db.prepare(`SELECT MAX(date) AS d FROM fx_rates WHERE base = 'eur' AND quote = 'usd'`).get()
    ).toEqual({ d: fxRatesMaxBefore });
  });
});

describe("runGlobalSyncAll: Banco Central's monthly series wait for day 9", () => {
  const bcentral = (url: string) => (url.includes("bcentral.cl") ? new Response("busy", { status: 500 }) : null);

  beforeEach(() => {
    vi.stubEnv("BCENTRAL_EMAIL", "vitest@example.invalid");
    vi.stubEnv("BCENTRAL_PASSWORD", "vitest");
    routes = [bcentral];
  });

  it("asks nothing on the 8th", async () => {
    vi.setSystemTime(new Date("2030-01-09T02:59:00Z")); // 23:59 Chile on the 8th (already the 9th in UTC)

    const code = await runGlobalSyncAll({ sources: ["sbif_uf", "sbif_utm", "sbif_ipc", "sbif_ipc_food"] });

    expect(code).toBe(0);
    expect(calls).toEqual([]);
    expect(readState().sbifUfLastSyncYmd).toBeUndefined();
  });

  it("runs the UF step from the 9th, Chile time", async () => {
    vi.setSystemTime(new Date("2030-01-09T03:00:00Z")); // 00:00 Chile, the 9th

    const logBefore = maxId("app_messages");

    const code = await runGlobalSyncAll({ sources: ["sbif_uf"] });

    expect(calls.some((c) => c.url.includes("si3.bcentral.cl"))).toBe(true);
    // Banco Central answered 500: the step failed, the run says so.
    expect(code).toBe(1);
    expect(syncLogBodiesSince(logBefore).join("\n")).toContain("BCentral UF");
  });
});

describe("runGlobalSyncAll: UF and UTM without a Banco Central account", () => {
  const sii = (url: string) => (url.includes("www.sii.cl/valores_y_fechas/") ? new Response("busy", { status: 500 }) : null);
  const SII_SOURCES = ["sii_uf", "sii_utm", "sii_ipc", "sii_observado"] as const;

  beforeEach(() => {
    vi.stubEnv("NW_TRACKER_ROOT_DOTENV", "0");
    routes = [sii];
  });
  afterEach(() => {
    db.prepare(`DELETE FROM app_messages WHERE condition_key = ?`).run(BCENTRAL_CREDENTIALS_CONDITION_KEY);
  });

  it("asks the SII's tables, on any day of the month, and a failure is the source's own", async () => {
    vi.stubEnv("BCENTRAL_EMAIL", "");
    vi.stubEnv("BCENTRAL_PASSWORD", "");
    vi.setSystemTime(new Date("2030-01-05T15:00:00Z")); // the 5th: before Banco Central's day 9
    const logBefore = maxId("app_messages");
    const ufBefore = db.prepare(`SELECT COUNT(*) AS n FROM uf_daily`).get();

    const code = await runGlobalSyncAll({ sources: SII_SOURCES });

    expect(calls.map((c) => c.url)).toEqual(
      expect.arrayContaining([expect.stringContaining("/uf/uf"), expect.stringContaining("/utm/utm")])
    );
    expect(calls.some((c) => c.url.includes("bcentral.cl"))).toBe(false);
    // The SII answered 500: both steps failed under their own names, and nothing was stored.
    expect(code).toBe(1);
    const log = syncLogBodiesSince(logBefore).join("\n");
    expect(log).toContain("SII UF");
    expect(log).toContain("SII UTM");
    expect(streakFailures("sii_uf")).toBe(1);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM uf_daily`).get()).toEqual(ufBefore);
  });

  it("with credentials the SII's sources are not steps: Banco Central keeps both series", async () => {
    vi.stubEnv("BCENTRAL_EMAIL", "vitest@example.invalid");
    vi.stubEnv("BCENTRAL_PASSWORD", "vitest");

    const code = await runGlobalSyncAll({ sources: SII_SOURCES });

    expect(code).toBe(0);
    expect(calls).toEqual([]);
  });
});

describe("runGlobalSyncAll: the Fintual goals", () => {
  const goalsJobs = () =>
    db.prepare(`SELECT status, enqueued_by, payload_json FROM jobs WHERE dedupe_key = 'ingest.unit:nightly:fintual-goals'`).all() as { status: string; enqueued_by: string; payload_json: string }[];
  const forget = () => {
    db.prepare(`DELETE FROM jobs WHERE dedupe_key = 'ingest.unit:nightly:fintual-goals'`).run();
    db.prepare(`DELETE FROM sync_source_failure_streaks WHERE source IN ('fintual', 'fintual_official_serie')`).run();
  };
  const sync = (opts: { dryRun?: boolean } = {}) => runGlobalSyncAll({ ...opts, sources: ["fintual"] });

  beforeEach(() => {
    vi.stubEnv("INGEST_SCHEDULER_ENABLED", "1");
    forget();
    // The next-day verifier: the official serie has nothing new. Nothing else of Fintual's is routed.
    routes = [(url) => (url.startsWith("https://inversiones.fintual.com/") ? json([]) : null)];
  });
  afterEach(forget);

  it("are asked of ingest once while the read waits, by the scheduler, and the public prices are checked", async () => {
    const logBefore = maxId("app_messages");
    expect(await sync()).toBe(0);
    expect(goalsJobs()).toEqual([{ status: "queued", enqueued_by: "scheduler", payload_json: expect.any(String) as string }]);
    // By nobody's hand: the run keeps the preventive guards.
    expect(JSON.parse(goalsJobs()[0]!.payload_json)).toEqual({ slot: WED_EVENING.toISOString(), poll: "nightly", unit: "fintual-goals" });
    expect(syncLogBodiesSince(logBefore).join("\n")).toMatch(/Fintual: the goals' read was queued as job \d+/);
    expect(await sync()).toBe(0);
    expect(goalsJobs()).toHaveLength(1);
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.filter((c) => !c.url.startsWith("https://inversiones.fintual.com/"))).toEqual([]);
  });

  it("asking is no success of the source: its failures and the mark a person set stay", async () => {
    db.prepare(`INSERT INTO sync_source_failure_streaks (source, failing_since, last_failure_at, failures, last_error) VALUES ('fintual', '2030-01-16 20:00:00', '2030-01-16 20:00:00', 3, 'x')`).run();
    fs.writeFileSync(path.join(filesDir, ".global-sync-state.json"), JSON.stringify({ userForcedStale: ["fintual"] }));
    expect(await sync()).toBe(0);
    expect(streakFailures("fintual")).toBe(3);
    expect(readState().userForcedStale).toEqual(["fintual"]);
  });

  it("are not asked for by a dry run, nor before 18:00, and a server that starts no ingest run names the command", async () => {
    expect(await sync({ dryRun: true })).toBe(0);
    vi.setSystemTime(new Date("2030-01-16T15:00:00Z"));
    fs.writeFileSync(path.join(filesDir, ".global-sync-state.json"), JSON.stringify({ fintualLastCheckYmd: "2030-01-15", fintualEveningSettledYmd: "2030-01-15", fintualLastPublishYmd: "2030-01-15", fintualLastAppliedPublishYmd: "2030-01-15", fintualLastCheckSig: "a", fintualLastAppliedSig: "a" }));
    expect(await sync()).toBe(0);
    vi.setSystemTime(WED_EVENING);
    vi.stubEnv("INGEST_SCHEDULER_ENABLED", "0");
    const logBefore = maxId("app_messages");
    expect(await sync()).toBe(0);
    expect(syncLogBodiesSince(logBefore).join("\n")).toContain("npm run import:fintual-goals -w nw-tracker-ingest -- --apply");
    expect(goalsJobs()).toEqual([]);
  });

  it("the failed serie check beside the ask is a failed attempt of the official serie source, counted once", async () => {
    routes.unshift((url) => (url.startsWith("https://inversiones.fintual.com/") ? new Response("down", { status: 503 }) : null));

    expect(await sync()).toBe(1);
    expect(streakFailures("fintual")).toBeNull();
    expect(streakFailures("fintual_official_serie")).toBe(1);

    // With its own step in the run too, the step reports that check: still one attempt, no «recovered».
    const logBefore = maxId("app_messages");
    expect(await runGlobalSyncAll({ sources: ["fintual", "fintual_official_serie"] })).toBe(1);
    expect(streakFailures("fintual_official_serie")).toBe(2);
    expect(
      db.prepare(`SELECT COUNT(*) AS n FROM app_messages WHERE id > ? AND title LIKE 'Sync source recovered:%'`).get(logBefore)
    ).toEqual({ n: 0 });
  });
});
