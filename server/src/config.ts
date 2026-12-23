import { LIVE_QUOTES_DEFAULT_INTERVAL_MS } from "nw-tracker-contracts/dto/apiConstants";
import { parseEnvFlag } from "nw-tracker-contracts";
import { DEMO_SYNC_DISABLED_SOURCES, type GlobalSyncSource } from "./syncSourceIds.js";

/**
 * The server's configuration: every flag and tuning variable it reads from the environment,
 * parsed by one set of rules (2026-11-07, docs/untangle-plan.md F14).
 *
 * - **One truthiness rule.** A flag is on for `1` / `true` / `yes`, off for `0` / `false` / `no`
 *   (case and surrounding space ignored), its default when unset or empty; anything else throws.
 * - **One default order.** A flag's value is, first to last: what the environment sets
 *   explicitly; the demo's default (`DEMO_MODE=1`); the background-jobs default
 *   (`BACKGROUND_JOBS_ENABLED=0`); the built-in default. Until 2026-11-07 the demo and
 *   background defaults were written into `process.env` at boot, in whichever order `index.ts`
 *   called them.
 * - **When it is read.** `index.ts` calls {@link initServerConfig} once, after `loadRootDotenv()`:
 *   from then on every flag is the boot value, a restart picks up a change. Code that never calls
 *   it (tests, one-off scripts) reads the current `process.env` on each call, so a test may set a
 *   variable and see it. Credentials (`BCENTRAL_*`, `COINGECKO_API_KEY`, `INGEST_TOKEN`) are not
 *   here: they are read where used after `loadRootDotenv()`, so a key added to `.env` is picked up
 *   without a restart.
 */

export type DeploymentProfile = {
  /** `DEMO_MODE`: the hosted, public, read-only demo. */
  demo: boolean;
  /** The `/api` is read-only (the demo's write guard, `httpSecurity.ts`). */
  readOnlyApi: boolean;
  /** Sync sources this deployment never runs (shown «Not configured»). */
  disabledSyncSources: ReadonlySet<GlobalSyncSource>;
  /** Where UNO's official valor cuota comes from (`afpUnoOfficialSync.ts`). */
  afpUnoOfficialSource: "sp" | "uno_api";
  /** The market schedulers sleep while nobody browses (`demoMarketActivity.ts`). */
  marketAwakeGate: boolean;
  /** The usage log is written to the demo's analytics file, not the main DB (`usageDb.ts`). */
  usageInAnalyticsDb: boolean;
  /**
   * The dashboard dims the accounts of a stale sync source (`syncStatusPayload().stale_dimming`).
   * Off on the demo: its sources sync only while someone browses, so a first visit would see
   * every market account dimmed for staleness the demo makes by design.
   */
  dimsStaleSyncAccounts: boolean;
  /**
   * The global toast tells when to pay the card-paid mortgage cuota (`/api/reminders/mortgage-uf`).
   * Off on the demo: a timing tip on a synthetic loan reads as advice to every visitor. The
   * calendar still dates the cuota on its best UF day.
   */
  showsMortgageUfReminder: boolean;
};

export type ServerConfig = {
  port: number;
  bindHost: string;
  corsOrigins: string[];
  /**
   * `ALLOWED_HOSTS` (comma-separated hostnames): the names besides loopback and the CORS origins'
   * hosts that a request's `Host` may carry (`hostAllowlistMiddleware`, httpSecurity.ts) — the
   * public name a proxy forwards and the private-network address. Lowercased, port dropped.
   */
  allowedHosts: string[];
  profile: DeploymentProfile;
  backgroundJobs: boolean;
  globalSync: { enabled: boolean; intervalMs: number; nyseStaleIntervalMs: number; wakeGapMs: number };
  liveQuotes: {
    enabled: boolean;
    intervalMs: number;
    sessionIntervalMs: number;
    retentionHours: number;
    /** Explicit `LIVE_QUOTES_MAX_AGE_MS`, or 2 × the interval. */
    maxAgeMs: number;
    streamEnabled: boolean;
    streamUrl: string;
    flushGapMs: number;
  };
  dbBackup: { enabled: boolean; keep: number; dir: string | null; dirKeep: number; dirMonthly: boolean };
  cacheWarm: boolean;
  /** The nightly demo-market publish (`demoMarketPublishJob.ts`); also needs `DEMO_MARKET_PUBLISH_TOKEN`. */
  demoMarketPublish: boolean;
  usageLog: boolean;
  /** The daily «Document not received» check (`lateDocuments.ts`); never on the demo. */
  lateDocumentCheck: boolean;
  /** The daily reminders job (`reminders.ts`); never on the demo. */
  reminders: boolean;
  /** The «Últimos movimientos» order log (`latestMovementOrderLog.ts`); never on the demo. */
  latestMovementsOrderLog: boolean;
  /**
   * `CONDITION_TRIAGE_ENABLED` (default off, never on the demo): the 07:40 Chile pick of open
   * conditions for the triage worker (docs/condition-triage-plan.md §1.2). «Investigate now» works
   * whatever it says; nothing runs without the worker agent.
   */
  conditionTriage: boolean;
  /** `CONDITION_TRIAGE_AUTO_APPLY` (default off, never on the demo): a fix of a kind switched to automatic is applied on receipt (§4.4). */
  conditionTriageAutoApply: boolean;
  /**
   * `SHIPMENT_TRACKING_17TRACK_ENABLED` (default off, never on the demo): a shipment's tracking
   * number with no carrier of its own is read through 17TRACK (reader `track17`), which then knows
   * that number. The key is the ingest service's (Keychain `nw-tracker-17track`).
   */
  shipmentTracking17Track: boolean;
  /** The ingest scheduler (`ingestRunScheduler.ts`): only the primary instance's LaunchAgent sets it. */
  ingestScheduler: boolean;
  /** The job queue's executor (`jobQueueExecutor.ts`); defaults to the ingest scheduler's value. */
  jobQueueExecutor: boolean;
  bcentralGate: { minIntervalMs: number; backoffBaseMs: number; backoffMaxMs: number };
  log: {
    verbose: boolean;
    http: boolean;
    httpOut: boolean;
    db: boolean;
    dbAll: boolean;
    perf: boolean;
    /** `DEBUG_DB_SLOW_MS` (null when unset); `serverLog.ts` derives the threshold. */
    dbSlowMs: number | null;
    timeZone: string;
    /** `SERVER_LOG_TIMESTAMPS`: prefix console lines with the Chile time (default on). */
    timestamps: boolean;
  };
};

/** The flags `BACKGROUND_JOBS_ENABLED=0` defaults off. */
export const BACKGROUND_JOB_FLAGS = [
  "GLOBAL_SYNC_ENABLED",
  "LIVE_QUOTES_SYNC_ENABLED",
  "DB_BACKUP_ENABLED",
  "CACHE_WARM_ENABLED",
  "USAGE_LOG_ENABLED",
  "INGEST_SCHEDULER_ENABLED",
  "JOB_QUEUE_EXECUTOR_ENABLED",
  "DEMO_MARKET_PUBLISH_ENABLED",
  "LATE_DOCUMENT_CHECK_ENABLED",
  "REMINDERS_ENABLED",
  "LATEST_MOVEMENTS_ORDER_LOG_ENABLED",
  "CONDITION_TRIAGE_ENABLED",
] as const;

/**
 * The demo's defaults: the market syncs run (only while someone browses), backups are pointless
 * against a DB that can be generated again, and the usage log goes to the demo's own analytics file.
 */
export const DEMO_FLAG_DEFAULTS: Readonly<Record<string, boolean>> = {
  GLOBAL_SYNC_ENABLED: true,
  LIVE_QUOTES_SYNC_ENABLED: true,
  DB_BACKUP_ENABLED: false,
  USAGE_LOG_ENABLED: true,
};

const DEFAULT_DEV_ORIGINS = [
  "http://localhost:5173",
  "http://127.0.0.1:5173",
  "http://localhost:4173",
  "http://127.0.0.1:4173",
];

/** The flag rule, shared with the ingest service (`nw-tracker-contracts`, `formats/flags.ts`). */
export { parseEnvFlag };

/** A positive number, or the fallback when unset or empty; anything else throws. */
function positiveNumber(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${name}=${JSON.stringify(env[name])}: expected a positive number`);
  return n;
}

function nonNegativeNumber(name: string, raw: string): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${name}=${JSON.stringify(raw)}: expected a number ≥ 0`);
  return n;
}

function positiveInteger(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  return Math.trunc(positiveNumber(env, name, fallback));
}

/**
 * The hostname of a `Host` header value or a bare host entry: lowercased, port and trailing dot
 * dropped, an IPv6 literal kept in brackets (`[::1]`). Null when empty.
 */
export function hostHeaderHostname(raw: string): string | null {
  const v = raw.trim().toLowerCase();
  if (!v) return null;
  let host: string;
  if (v.startsWith("[")) {
    const end = v.indexOf("]");
    host = end < 0 ? v : v.slice(0, end + 1);
  } else {
    const colon = v.indexOf(":");
    host = colon < 0 ? v : v.slice(0, colon);
  }
  if (host.endsWith(".")) host = host.slice(0, -1);
  return host || null;
}

/** `ALLOWED_HOSTS`: hostnames only; a URL or a path is an authoring error. */
function allowedHostsFromEnv(env: NodeJS.ProcessEnv): string[] {
  const out: string[] = [];
  for (const entry of (env.ALLOWED_HOSTS ?? "").split(",")) {
    if (!entry.trim()) continue;
    if (entry.includes("/")) {
      throw new Error(`ALLOWED_HOSTS entry ${JSON.stringify(entry.trim())}: expected a hostname (no scheme or path)`);
    }
    const host = hostHeaderHostname(entry);
    if (host) out.push(host);
  }
  return out;
}

function text(env: NodeJS.ProcessEnv, name: string): string | null {
  const v = env[name]?.trim();
  return v ? v : null;
}

/** Parse the whole configuration from `env` (pure). */
export function parseServerConfig(env: NodeJS.ProcessEnv): ServerConfig {
  const demo = parseEnvFlag("DEMO_MODE", env.DEMO_MODE) ?? false;
  const backgroundJobs = parseEnvFlag("BACKGROUND_JOBS_ENABLED", env.BACKGROUND_JOBS_ENABLED) ?? true;
  const flag = (name: string, builtIn: boolean): boolean => {
    const explicit = parseEnvFlag(name, env[name]);
    if (explicit != null) return explicit;
    if (demo && name in DEMO_FLAG_DEFAULTS) return DEMO_FLAG_DEFAULTS[name]!;
    if (!backgroundJobs && (BACKGROUND_JOB_FLAGS as readonly string[]).includes(name)) return false;
    return builtIn;
  };
  // A second ingest scheduler would start every bank run twice, so `BACKGROUND_JOBS_ENABLED=0`
  // turns it off whatever its own flag says.
  const ingestScheduler = backgroundJobs && (parseEnvFlag("INGEST_SCHEDULER_ENABLED", env.INGEST_SCHEDULER_ENABLED) ?? false);
  const jobQueueExecutor = backgroundJobs && (parseEnvFlag("JOB_QUEUE_EXECUTOR_ENABLED", env.JOB_QUEUE_EXECUTOR_ENABLED) ?? ingestScheduler);
  const liveIntervalMs = positiveNumber(env, "LIVE_QUOTES_INTERVAL_MS", LIVE_QUOTES_DEFAULT_INTERVAL_MS);
  const corsFromEnv = (env.CORS_ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const verbose = parseEnvFlag("DEBUG_VERBOSE", env.DEBUG_VERBOSE) ?? false;
  const dbSlowRaw = text(env, "DEBUG_DB_SLOW_MS");
  return {
    port: positiveInteger(env, "PORT", 3001),
    bindHost: text(env, "HOST") ?? "127.0.0.1",
    corsOrigins: corsFromEnv.length > 0 ? corsFromEnv : DEFAULT_DEV_ORIGINS,
    allowedHosts: allowedHostsFromEnv(env),
    profile: {
      demo,
      readOnlyApi: demo,
      disabledSyncSources: new Set(demo ? DEMO_SYNC_DISABLED_SOURCES : []),
      afpUnoOfficialSource: demo ? "uno_api" : "sp",
      marketAwakeGate: demo,
      usageInAnalyticsDb: demo,
      dimsStaleSyncAccounts: !demo,
      showsMortgageUfReminder: !demo,
    },
    backgroundJobs,
    globalSync: {
      enabled: flag("GLOBAL_SYNC_ENABLED", true),
      intervalMs: positiveNumber(env, "GLOBAL_SYNC_INTERVAL_MS", 15 * 60 * 1000),
      nyseStaleIntervalMs: positiveNumber(env, "GLOBAL_SYNC_NYSE_STALE_INTERVAL_MS", 3 * 60 * 1000),
      wakeGapMs: positiveNumber(env, "GLOBAL_SYNC_WAKE_GAP_MS", 5 * 60 * 1000),
    },
    liveQuotes: {
      enabled: flag("LIVE_QUOTES_SYNC_ENABLED", true),
      intervalMs: liveIntervalMs,
      sessionIntervalMs: positiveNumber(env, "LIVE_QUOTES_SESSION_INTERVAL_MS", 2 * 60 * 1000),
      retentionHours: positiveNumber(env, "LIVE_QUOTES_RETENTION_HOURS", 48),
      maxAgeMs: positiveNumber(env, "LIVE_QUOTES_MAX_AGE_MS", liveIntervalMs * 2),
      streamEnabled: flag("LIVE_QUOTES_STREAM_ENABLED", true),
      streamUrl: text(env, "LIVE_QUOTES_STREAM_URL") ?? "wss://streamer.finance.yahoo.com/?version=2",
      flushGapMs: positiveNumber(env, "LIVE_QUOTES_FLUSH_GAP_MS", 5_000),
    },
    dbBackup: {
      enabled: flag("DB_BACKUP_ENABLED", true),
      keep: positiveInteger(env, "DB_BACKUP_KEEP", 30),
      dir: text(env, "DB_BACKUP_DIR"),
      dirKeep: positiveInteger(env, "DB_BACKUP_DIR_KEEP", 60),
      dirMonthly: flag("DB_BACKUP_DIR_MONTHLY", true),
    },
    cacheWarm: flag("CACHE_WARM_ENABLED", true),
    // Never on the demo itself, whatever the flag says: it is what the demo reads.
    demoMarketPublish: !demo && flag("DEMO_MARKET_PUBLISH_ENABLED", true),
    usageLog: flag("USAGE_LOG_ENABLED", true),
    // Never on the demo, whatever the flag says: its documents are generated, nobody awaits them.
    lateDocumentCheck: !demo && flag("LATE_DOCUMENT_CHECK_ENABLED", true),
    // Never on the demo: nobody there set a reminder.
    reminders: !demo && flag("REMINDERS_ENABLED", true),
    latestMovementsOrderLog: !demo && flag("LATEST_MOVEMENTS_ORDER_LOG_ENABLED", true),
    conditionTriage: !demo && flag("CONDITION_TRIAGE_ENABLED", false),
    conditionTriageAutoApply: !demo && flag("CONDITION_TRIAGE_AUTO_APPLY", false),
    // Sends tracking numbers to a third party: only when turned on, never on the demo.
    shipmentTracking17Track: !demo && flag("SHIPMENT_TRACKING_17TRACK_ENABLED", false),
    ingestScheduler,
    jobQueueExecutor,
    bcentralGate: {
      minIntervalMs: positiveNumber(env, "BCENTRAL_MIN_REQUEST_INTERVAL_MS", positiveNumber(env, "SBIF_MIN_REQUEST_INTERVAL_MS", 3_000)),
      backoffBaseMs: positiveNumber(env, "BCENTRAL_BACKOFF_BASE_MS", positiveNumber(env, "SBIF_BACKOFF_BASE_MS", 15 * 60 * 1000)),
      backoffMaxMs: positiveNumber(env, "BCENTRAL_BACKOFF_MAX_MS", positiveNumber(env, "SBIF_BACKOFF_MAX_MS", 6 * 60 * 60 * 1000)),
    },
    log: {
      verbose,
      http: verbose || (parseEnvFlag("DEBUG_HTTP", env.DEBUG_HTTP) ?? false),
      httpOut: verbose || (parseEnvFlag("DEBUG_HTTP_OUT", env.DEBUG_HTTP_OUT) ?? false),
      db: verbose || (parseEnvFlag("DEBUG_DB", env.DEBUG_DB) ?? false),
      dbAll: (parseEnvFlag("DEBUG_DB_ALL", env.DEBUG_DB_ALL) ?? false) || (verbose && dbSlowRaw === "0"),
      perf: verbose || (parseEnvFlag("DEBUG_PERF", env.DEBUG_PERF) ?? false),
      dbSlowMs: dbSlowRaw == null ? null : nonNegativeNumber("DEBUG_DB_SLOW_MS", dbSlowRaw),
      timeZone: text(env, "SERVER_LOG_TIMEZONE") ?? "America/Santiago",
      timestamps: parseEnvFlag("SERVER_LOG_TIMESTAMPS", env.SERVER_LOG_TIMESTAMPS) ?? true,
    },
  };
}

/**
 * Variables read **live**: on each call, never frozen at boot. Three reasons a variable is here
 * and not in {@link ServerConfig}: it is a credential (a key added to `.env` works without a
 * restart, and scripts load `.env` themselves before the first call); tests and one-off scripts
 * set it after the modules are loaded (file and folder overrides, the test database); or it is
 * read by code that also runs outside the server (the demo generator, the publish script).
 * This list is every such variable the server reads — a new one is added here, never read from
 * `process.env` where it is used. (`db.ts`, `rootDotenv.ts` and the migration hooks keep their own reads.)
 */
export const LIVE_ENV_VARS = [
  // Credentials and tokens.
  "BCENTRAL_EMAIL",
  "BCENTRAL_PASSWORD",
  "COINGECKO_API_KEY",
  "FINTUAL_COOKIE",
  "FINTUAL_EMAIL",
  "FINTUAL_PASSWORD",
  "INGEST_TOKEN",
  "DEMO_MARKET_PUBLISH_TOKEN",
  // A secret: whoever has the address can deploy the demo.
  "DEMO_DEPLOY_HOOK_URL",
  "DEMO_ANALYTICS_SALT",
  "DEMO_OWNER_CODE",
  // The push topic is a secret (anyone who knows it reads the pushes); its server is not.
  "NTFY_TOPIC",
  "NTFY_SERVER",
  // Where things are.
  "INGEST_URL",
  "DEMO_MARKET_REPO",
  "DEMO_ANALYTICS_DB",
  "CFRASER_CSV_DIR",
  "CFRASER_PDFS_DIR",
  "CFRASER_CHECKING_CARTOLAS_DIR",
  "CFRASER_CHECKING_CARTOLA_PDFS_DIR",
  "CFRASER_CUENTA_VISTA_PDFS_DIR",
  "CFRASER_CARTOLA_PARSED_JSON_DIR",
  "NW_TRACKER_TEST_DB",
  "NW_TRACKER_CC_CARDS",
  "NW_TRACKER_ORGANIZE_IDENTIFIERS",
  // Behaviour.
  "PORTFOLIO_START_YMD",
  "SERVE_CLIENT_DIST",
  "INGEST_ALLOW_REMOTE",
  "DEMO_V2_TRACE",
  "VITEST",
] as const;

/** A live variable: one of {@link LIVE_ENV_VARS}, or a Banco Central series override. */
export type LiveEnvVar = (typeof LIVE_ENV_VARS)[number] | `BCENTRAL_SERIES_${string}`;

/** `name` as the environment has it now, untouched (a password keeps its spaces). Live. */
export function liveEnvRaw(name: LiveEnvVar, env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env[name];
}

/** `name` as the environment has it now, trimmed; null when unset or empty. Live. */
export function liveEnvText(name: LiveEnvVar, env: NodeJS.ProcessEnv = process.env): string | null {
  return text(env, name);
}

/** `name` as a flag by {@link parseEnvFlag}'s rule, off when unset or empty. Live. */
export function liveEnvFlag(name: LiveEnvVar, env: NodeJS.ProcessEnv = process.env): boolean {
  return parseEnvFlag(name, env[name]) ?? false;
}

let bootConfig: ServerConfig | null = null;

/** Parse once at boot (after `loadRootDotenv()`); every later {@link serverConfig} call reads it. */
export function initServerConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  bootConfig = parseServerConfig(env);
  return bootConfig;
}

/** The boot configuration; before {@link initServerConfig} (tests, scripts), the current env. */
export function serverConfig(): ServerConfig {
  return bootConfig ?? parseServerConfig(process.env);
}

export function deploymentProfile(): DeploymentProfile {
  return serverConfig().profile;
}

/** One line for the boot log. */
export function describeServerConfig(c: ServerConfig): string {
  const on = (b: boolean) => (b ? "on" : "off");
  return (
    `config: ${c.profile.demo ? "demo" : "personal"} profile; background jobs ${on(c.backgroundJobs)}; ` +
    `global sync ${on(c.globalSync.enabled)}, live quotes ${on(c.liveQuotes.enabled)}, backup ${on(c.dbBackup.enabled)}, ` +
    `cache warm ${on(c.cacheWarm)}, usage log ${on(c.usageLog)}, late documents ${on(c.lateDocumentCheck)}, reminders ${on(c.reminders)}, condition triage ${on(c.conditionTriage)}, movements order log ${on(c.latestMovementsOrderLog)}, 17TRACK ${on(c.shipmentTracking17Track)}, ingest scheduler ${on(c.ingestScheduler)}, ` +
    `job executor ${on(c.jobQueueExecutor)}`
  );
}
