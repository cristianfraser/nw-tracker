/**
 * The global sync orchestrator (`runGlobalSyncAll`) end to end, with every source's real code and
 * the network stubbed: one failing step never stops the later ones, the run always records its
 * log and saves the state, a dry run writes nothing, Banco Central's monthly series wait for day
 * 9, and the Fintual poll stores the goals NAV of tracked goals while naming an untracked one.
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
import { fintualGoals } from "./fintualGoals.js";
import { BCENTRAL_CREDENTIALS_CONDITION_KEY } from "./globalSyncAll.js";
import { securityPasswordOutput } from "nw-tracker-contracts/formats/keychainSecret";
import { SECURITY_ITEM_NOT_FOUND, useSecurityRun, type SecurityRun } from "./serverKeychain.js";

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
    expect(body).toContain("AFP UNO");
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

describe("runGlobalSyncAll: the Fintual poll", () => {
  const reserva = fintualGoals().find((g) => g.seriesKey === "fintual_cert_reserva2")!;
  const UNTRACKED_GOAL = "990001";
  let accountId = 0;

  beforeAll(() => {
    const leaf = db.prepare(`SELECT id FROM asset_groups WHERE slug = 'cash_eqs__fondo_reserva'`).get() as
      | { id: number }
      | undefined;
    const group = leaf ?? (db.prepare(`SELECT id FROM asset_groups ORDER BY id LIMIT 1`).get() as { id: number });
    expect(db.prepare(`SELECT 1 FROM accounts WHERE import_key = ?`).get(reserva.importKey)).toBeUndefined();
    accountId = Number(
      db
        .prepare(`INSERT INTO accounts (asset_group_id, name, notes, import_key, fund_series_key) VALUES (?, ?, ?, ?, ?)`)
        .run(group.id, "Vitest sync-all Reserva", reserva.importKey, reserva.importKey, reserva.seriesKey).lastInsertRowid
    );
  });

  afterAll(() => {
    db.prepare(`DELETE FROM fintual_goal_navs WHERE account_id = ?`).run(accountId);
    db.prepare(`DELETE FROM fintual_goal_sightings WHERE goal_id = ?`).run(UNTRACKED_GOAL);
    db.prepare(`DELETE FROM valuations WHERE account_id = ?`).run(accountId);
    db.prepare(`DELETE FROM fund_unit_daily WHERE series_key = ?`).run(reserva.seriesKey);
    db.prepare(`DELETE FROM accounts WHERE id = ?`).run(accountId);
  });

  const tokenFile = () => path.join(filesDir, ".fintual-api-session.json");

  beforeEach(() => {
    vi.stubEnv("FINTUAL_EMAIL", "vitest@example.invalid");
    vi.stubEnv("FINTUAL_PASSWORD", "vitest");
    vi.stubEnv("FINTUAL_COOKIE", "vitest-cookie");
    // An installation from when Fintual gave out a token.
    fs.writeFileSync(tokenFile(), JSON.stringify({ email: "vitest@example.invalid", token: "vitest-token", updatedAt: "2030-01-16T00:00:00Z" }));
    routes = [
      (url) =>
        url === "https://fintual.cl/api/goals"
          ? json({
              data: [
                { id: reserva.goalId, attributes: { name: "Reserva", nav: 150_000, goal_type: "inbox", regime: null } },
                { id: UNTRACKED_GOAL, attributes: { name: "Vitest side goal", nav: 42_000, goal_type: "investment" } },
              ],
            })
          : null,
      (url, method) =>
        url === "https://fintual.cl/gql/" && method === "POST"
          ? json({
              data: {
                balance: {
                  closureDate: "2030-01-16",
                  accruedValuationAmount: 150_000,
                  invested: {
                    closureDate: "2030-01-16",
                    sharesValuationAmount: 150_000,
                    p0: {
                      closureDate: "2030-01-16",
                      portfolioSharesBalance: {
                        sharesValuationAmount: 150_000,
                        sharesBreakdown: [{ sharesQuantity: 100, ticker: "VITESTSERIE" }],
                        tickerValuationAmountsBreakdown: [{ amount: 150_000, ticker: "VITESTSERIE" }],
                      },
                    },
                  },
                  pending: {
                    pendingFulfillmentDepositsAmount: 0,
                    pendingFulfillmentWithdrawalsAmount: 0,
                    pendingPaymentWithdrawalsAmount: 0,
                  },
                },
              },
            })
          : null,
      // The next-day verifier: the official serie has nothing new.
      (url) => (url.startsWith("https://inversiones.fintual.com/") ? json([]) : null),
    ];
  });

  it("a dry run polls but stores no goals NAV and no cuota", async () => {
    const code = await runGlobalSyncAll({ dryRun: true, sources: ["fintual"] });

    expect(code).toBe(0);
    expect(calls.some((c) => c.url === "https://fintual.cl/gql/")).toBe(true);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM fintual_goal_navs WHERE account_id = ?`).get(accountId)).toEqual({ n: 0 });
    expect(db.prepare(`SELECT COUNT(*) AS n FROM fund_unit_daily WHERE series_key = ?`).get(reserva.seriesKey)).toEqual({ n: 0 });
    expect(fs.existsSync(path.join(filesDir, ".global-sync-state.json"))).toBe(false);
  });

  it("stores the tracked goal's NAV and names the untracked goal without failing", async () => {
    const logBefore = maxId("app_messages");

    const code = await runGlobalSyncAll({ sources: ["fintual"] });

    expect(code).toBe(0);
    expect(
      db
        .prepare(`SELECT goal_id, account_id, nav_amount, currency, polled_ymd FROM fintual_goal_navs WHERE goal_id IN (?, ?)`)
        .all(reserva.goalId, UNTRACKED_GOAL)
    ).toEqual([
      { goal_id: reserva.goalId, account_id: accountId, nav_amount: 150_000, currency: "clp", polled_ymd: "2030-01-16" },
    ]);
    // Priced from Fintual's own share count.
    expect(
      db.prepare(`SELECT unit_value FROM fund_unit_daily WHERE series_key = ? AND day = '2030-01-16'`).get(reserva.seriesKey)
    ).toEqual({ unit_value: 1500 });
    const [body] = syncLogBodiesSince(logBefore);
    expect(body).toContain(`goal ${UNTRACKED_GOAL}`);
    expect(body).toContain("not tracked");
    expect(body).not.toContain("Errors");
    // The untracked goal is read once more, for the figures that will prove its serie; nothing prices it.
    expect(calls.filter((c) => c.url === "https://fintual.cl/gql/")).toHaveLength(2);
    expect(db.prepare(`SELECT closure_ymd, unit_value FROM fintual_goal_sightings WHERE goal_id = ?`).get(UNTRACKED_GOAL)).toEqual({
      closure_ymd: "2030-01-16",
      unit_value: 1500,
    });
    expect(db.prepare(`SELECT 1 FROM fintual_goals WHERE goal_id = ?`).get(UNTRACKED_GOAL)).toBeUndefined();
    expect(readState().fintualLastCheckYmd).toBe("2030-01-16");
  });

  it("goals that cannot be read fail the Fintual step after the public serie check ran", async () => {
    db.prepare(`DELETE FROM sync_source_failure_streaks WHERE source IN ('fintual', 'fintual_official_serie')`).run();
    routes.unshift((url) => (url === "https://fintual.cl/api/goals" ? json({ error: "bad request" }, 400) : null));
    const logBefore = maxId("app_messages");

    const code = await runGlobalSyncAll({ sources: ["fintual"] });

    expect(code).toBe(1);
    expect(calls.some((c) => c.url.startsWith("https://inversiones.fintual.com/"))).toBe(true);
    expect(syncLogBodiesSince(logBefore).join("\n")).toContain("Fintual GET /goals HTTP 400");
    expect(streakFailures("fintual")).toBe(1);
    // The check itself worked: an attempt of its own source.
    expect(streakFailures("fintual_official_serie")).toBeNull();
  });

  describe("the web session", () => {
    const REFRESH = "https://fintual.cl/abff/auth/refresh";
    const KEPT = "auth_refresh_token=r1; monolith_token=m1";
    const conditions = (key: string) =>
      (db.prepare(`SELECT resolved_at FROM app_messages WHERE condition_key = ? ORDER BY id`).all(key) as { resolved_at: string | null }[]).map((r) =>
        r.resolved_at === null ? "open" : "resolved"
      );
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    /** The Keychain's session item; the sign-in's e-mail is there too, its password never read. */
    let stored: string | null;
    let passwordReads: number;
    /** The access token the site takes now. */
    let accepted: string;
    const forget = () => {
      db.prepare(`DELETE FROM app_messages WHERE condition_key IN ('fintual-login', 'sync:fintual')`).run();
      db.prepare(`DELETE FROM sync_source_failure_streaks WHERE source = 'fintual'`).run();
    };
    const sync = (opts: { dryRun?: boolean } = {}) => runGlobalSyncAll({ ...opts, sources: ["fintual"] });
    const signInCalls = () => calls.filter((c) => c.url.includes("access_tokens")).length;
    const webGoals = {
      me: { id: "7" },
      clReserves: [{ id: reserva.goalId, name: "Reserva" }],
      clGoals: [{ id: UNTRACKED_GOAL, name: "Vitest side goal" }],
      clApvAGoalsUserApvAGoal: null,
      clApvBGoalsUserApvBGoal: null,
      clApvDcGoalsUserApvDcGoal: null,
      clCustomAllocatedInvestments: [],
      clGroupGoals: [],
      clUserLatestAccruedBalance: {
        userAccruedBalancesBreakdown: {
          // No entry for the goal: its own balance states its worth.
          reserveAccruedBalances: [],
          goalAccruedBalances: [{ goalId: UNTRACKED_GOAL, accruedValuationAmount: 42_000 }],
          apvAGoalAccruedBalances: [],
          apvBGoalAccruedBalances: [],
        },
      },
    };

    beforeEach(() => {
      vi.stubEnv("NW_TRACKER_ROOT_DOTENV", "0");
      for (const name of ["FINTUAL_EMAIL", "FINTUAL_PASSWORD", "FINTUAL_COOKIE"]) vi.stubEnv(name, "");
      fs.rmSync(tokenFile(), { force: true });
      stored = null;
      passwordReads = 0;
      accepted = "m1";
      const security: SecurityRun = (args, input) => {
        if (args[0] === "-i") {
          stored = Buffer.from(/-X ([0-9a-f]+)/.exec(input ?? "")?.[1] ?? "", "hex").toString("utf8");
          return { status: 0, stdout: "", stderr: "" };
        }
        if (args.includes("nw-tracker-fintual-session")) {
          return stored === null ? { status: SECURITY_ITEM_NOT_FOUND, stdout: "", stderr: "" } : { status: 0, stdout: "", stderr: securityPasswordOutput(stored) };
        }
        if (!args.includes("nw-tracker-fintual")) return { status: SECURITY_ITEM_NOT_FOUND, stdout: "", stderr: "" };
        if (args.includes("-g")) passwordReads += 1;
        return { status: 0, stdout: `    "acct"<blob>="vitest@example.invalid"\n`, stderr: "" };
      };
      // The Keychain is asked on a Mac only.
      Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
      useSecurityRun(security);
      routes.unshift(
        (url, method) => (url === REFRESH && method === "POST" ? new Response("", { status: 401 }) : null),
        (url, _method, body, cookie) => {
          if (url !== "https://fintual.cl/gql/") return null;
          if (!cookie.includes(`monolith_token=${accepted}`)) return new Response("", { status: 401 });
          return body.includes('"NwTrackerGoals"') ? json({ data: webGoals }) : null;
        }
      );
      forget();
    });
    afterEach(() => {
      Object.defineProperty(process, "platform", platform);
      useSecurityRun(() => ({ status: SECURITY_ITEM_NOT_FOUND, stdout: "", stderr: "" }));
      forget();
    });

    it("values the goals of an installation that never had a token, and sends no password", async () => {
      stored = KEPT;
      db.prepare(`DELETE FROM fintual_goal_navs WHERE account_id = ?`).run(accountId);
      expect(await sync()).toBe(0);
      expect(db.prepare(`SELECT nav_amount FROM fintual_goal_navs WHERE account_id = ?`).all(accountId)).toEqual([{ nav_amount: 150_000 }]);
      expect(calls.some((c) => c.url === "https://fintual.cl/api/goals")).toBe(false);
      expect(signInCalls() + passwordReads).toBe(0);
      expect(conditions("fintual-login")).toEqual([]);
    });

    it("is renewed when it ran out, and the renewed one is kept", async () => {
      stored = KEPT;
      accepted = "m2";
      routes.unshift((url) => (url === REFRESH ? new Response("{}", { headers: { "Set-Cookie": "monolith_token=m2; Path=/; Max-Age=300" } }) : null));
      expect(await sync()).toBe(0);
      expect(calls.filter((c) => c.url === REFRESH)).toHaveLength(1);
      expect(stored).toBe("auth_refresh_token=r1; monolith_token=m2");
    });

    it("missing or ended, raises one condition however long it lasts, resolved by the poll after a sign-in", async () => {
      expect(await sync({ dryRun: true })).toBe(1);
      expect(conditions("fintual-login")).toEqual([]);

      expect(await sync()).toBe(1);
      stored = "auth_refresh_token=r0; monolith_token=m0";
      vi.setSystemTime(new Date("2030-01-17T23:00:00Z"));
      expect(await sync()).toBe(1);
      expect(conditions("fintual-login")).toEqual(["open"]);
      expect(conditions("sync:fintual")).toEqual([]);
      expect(db.prepare(`SELECT body FROM app_messages WHERE condition_key = 'fintual-login'`).get()).toMatchObject({
        body: expect.stringContaining("npm run fetch:fintual-session -w nw-tracker-ingest") as string,
      });
      expect(signInCalls() + passwordReads).toBe(0);

      vi.setSystemTime(WED_EVENING);
      stored = KEPT;
      expect(await sync()).toBe(0);
      expect(conditions("fintual-login")).toEqual(["resolved"]);
    });

    it("stands in for a saved token Fintual no longer takes, which stays on file", async () => {
      fs.writeFileSync(tokenFile(), JSON.stringify({ email: "vitest@example.invalid", token: "vitest-token" }));
      routes.unshift((url) => (url === "https://fintual.cl/api/goals" ? json({ error: "unauthorized" }, 401) : null));
      stored = KEPT;
      expect(await sync()).toBe(0);
      stored = null;
      expect(await sync()).toBe(1);
      expect(conditions("fintual-login")).toEqual(["open"]);
      expect(signInCalls()).toBe(0);
      expect(fs.existsSync(tokenFile())).toBe(true);
    });

    it("is not blamed for a failure of Fintual's own", async () => {
      stored = KEPT;
      routes.unshift((url) => (url === "https://fintual.cl/gql/" ? json({ errors: [{ message: "boom" }] }) : null));
      expect(await sync()).toBe(1);
      expect(conditions("fintual-login")).toEqual([]);
    });
  });

  it("the goals poll's failed serie check is a failed attempt of the official serie source, counted once", async () => {
    db.prepare(`DELETE FROM sync_source_failure_streaks WHERE source IN ('fintual', 'fintual_official_serie')`).run();
    routes.unshift((url) => (url.startsWith("https://inversiones.fintual.com/") ? new Response("down", { status: 503 }) : null));

    expect(await runGlobalSyncAll({ sources: ["fintual"] })).toBe(1);
    expect(streakFailures("fintual")).toBeNull();
    expect(streakFailures("fintual_official_serie")).toBe(1);

    // With its own step in the run too, the step reports the poll's check: still one attempt, no «recovered».
    const logBefore = maxId("app_messages");
    expect(await runGlobalSyncAll({ sources: ["fintual", "fintual_official_serie"] })).toBe(1);
    expect(streakFailures("fintual_official_serie")).toBe(2);
    expect(
      db.prepare(`SELECT COUNT(*) AS n FROM app_messages WHERE id > ? AND title LIKE 'Sync source recovered:%'`).get(logBefore)
    ).toEqual({ n: 0 });
  });
});
