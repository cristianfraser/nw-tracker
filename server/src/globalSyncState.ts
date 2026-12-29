import fs from "node:fs";
import path from "node:path";
import { insertAppMessage } from "./appMessages.js";
import { syncFilesDir } from "./syncFilesDir.js";
import { MARKET_EOD_SOURCES } from "./syncSourceIds.js";

export type GlobalSyncStateFile = {
  /** ISO time of the last successful AFP valor cuota fetch from the SP (see `afpUnoPublisherLag`). */
  afpUnoLastCheckedAt?: string;
  /** Latest day the SP printed a UNO Fondo A value at that fetch. */
  afpUnoLastPublishedYmd?: string;
  /** Last Chile calendar day we applied Fintual NAV (after 18:00 policy). */
  fintualLastAppliedYmd?: string;
  /** Fund cuota publish date (`as_of_date`) at last apply — may be before poll calendar day. */
  fintualLastAppliedPublishYmd?: string;
  /** Signature of mapped goals' NAV at last apply (stable ordering). */
  fintualLastAppliedSig?: string;
  /** Last Chile day we attempted Fintual fetch after 18:00 (even if no DB change). */
  fintualLastCheckYmd?: string;
  /** Fund publish date resolved at last post-18:00 poll. */
  fintualLastPublishYmd?: string;
  /** Mapped-goals NAV signature at the last post-18:00 poll (see {@link isFintualSyncStale}). */
  fintualLastCheckSig?: string;
  /** When the newest goals read applied here was made (`broker.goals` `read_at`): an older one changes nothing. */
  fintualGoalsLastReadAt?: string;
  /** Chile day when post-18:00 Fintual poll matched DB for both prior-day and today `as_of`. */
  fintualEveningSettledYmd?: string;
  /** `YYYY-MM` SBIF UF incremental sync succeeded for. */
  sbifUfMonth?: string;
  /** Chile day we last ran UF forward-publication sync (day ≥ 9). */
  sbifUfLastSyncYmd?: string;
  /** ISO time of the last UF run that asked BCentral and the SII (see `sbifUfPublisherLag`). */
  sbifUfLastCheckedAt?: string;
  /** ISO time `sii_observado` last asked the SII's dollar table (`isSiiObservadoStale`). */
  siiObservadoLastCheckedAt?: string;
  sbifUtmMonth?: string;
  sbifIpcMonth?: string;
  /** `YYYY-MM` the food IPC (division 01) sync succeeded for. */
  sbifIpcFoodMonth?: string;
  /** ISO timestamp of last failed BCentral dólar observado fetch (cleared on success). */
  sbifUsdLastErrorAt?: string;
  /** ISO timestamp of last failed BCentral euro observado fetch (cleared on success). */
  sbifEurLastErrorAt?: string;
  /** Last NYSE session date we synced EOD for SPY/VEA. */
  equityEodLastNySessionYmd?: string;
  /**
   * Latest NYSE session whose stored closes are Yahoo's settled daily-bar closes, not the chart
   * meta price that stands in right after the bell (`equityNyseEodSettledSessionYmd`).
   */
  equityEodNySettledSessionYmd?: string;
  /** ISO time of the last `stocks_nyse` run that asked Yahoo (see `stocksNysePublisherLag`). */
  equityEodNyLastCheckedAt?: string;
  /** ISO time of the last successful AFC CIC fetch from the SP (see `afcCicPublisherLag`). */
  afcCicLastCheckedAt?: string;
  /** Latest day the SP's CSV printed at that fetch. */
  afcCicLastPublishedYmd?: string;
  /** Last UTC day we synced crypto EOD. */
  equityEodLastCryptoUtcYmd?: string;
  /** Slot (`YYYY-MM-DD HH:MM`, Chile) of the last successful Risky Norris composition sync (`rnCompositionSlots.ts`). */
  fintualRnCompositionLastSlot?: string;
  /** Latest CMF portfolio filing month (YYYYMM) on record for the Risky Norris basket (`cmfRnPortfolioSync.ts`). */
  cmfRnPortfolioLastMonth?: string;
  /** Chile day of the last attempt to fetch the next CMF filing (one attempt per day). */
  cmfRnPortfolioLastCheckYmd?: string;
  /** ISO time of the last check of Fintual's official serie prices (`fintualPublicSeriePrice.ts`), beside the ask for the goals or by the dedicated source. */
  fintualOfficialSerieLastCheckedAt?: string;
  /** Sources marked stale from the sync log UI until the next successful sync step. */
  userForcedStale?: string[];
};

export function globalSyncStatePath(): string {
  return path.join(syncFilesDir(), ".global-sync-state.json");
}

function migrateUserForcedStaleSources(list: string[] | undefined): string[] | undefined {
  if (!list?.includes("equity_eod")) return list;
  const out = new Set<string>();
  for (const s of list) {
    if (s === "equity_eod") {
      out.add("stocks_nyse");
      for (const m of MARKET_EOD_SOURCES) out.add(m.source);
      out.add("crypto_eod");
    } else {
      out.add(s);
    }
  }
  return [...out];
}

function migrateLoadedState(state: GlobalSyncStateFile): GlobalSyncStateFile {
  const userForcedStale = migrateUserForcedStaleSources(state.userForcedStale);
  if (userForcedStale === state.userForcedStale) return state;
  return { ...state, userForcedStale };
}

/**
 * The last parse, keyed by the file's identity on disk: valuation readers ask for the state
 * once per mark (thousands of times per build), and the file changes a few times a day — by
 * this process (`saveGlobalSyncState` drops the memo) or by another one (a new mtime / size).
 * Callers get their own copy, since some edit what they read before saving it.
 */
let parsedState: { stamp: string; state: GlobalSyncStateFile } | null = null;

/**
 * The Fintual scheduling fields valuation consults (the APV proxy gate's settled check: poll and
 * publish days, the signatures' equality). The goals NAV itself is a table (`fintual_goal_navs`),
 * whose writes reach the caches through the change log. A sync run that changes these fields
 * without writing a row must still drop the cached values built on the old ones (`runGlobalSyncAll`).
 */
export function fintualValuationStateFingerprint(state: GlobalSyncStateFile): string {
  return JSON.stringify([
    state.fintualLastAppliedYmd ?? null,
    state.fintualLastAppliedPublishYmd ?? null,
    state.fintualLastAppliedSig ?? null,
    state.fintualLastCheckYmd ?? null,
    state.fintualLastPublishYmd ?? null,
    state.fintualLastCheckSig ?? null,
    state.fintualEveningSettledYmd ?? null,
  ]);
}

export function loadGlobalSyncState(): GlobalSyncStateFile {
  const p = globalSyncStatePath();
  // No state file is the first run: every source reads «never synced». Any other failure to
  // stat or read the file (permissions, I/O) throws — an unreadable state is not an empty one.
  const stat = fs.statSync(p, { throwIfNoEntry: false });
  if (!stat) return {};
  const stamp = `${stat.ino}|${stat.mtimeMs}|${stat.size}`;
  if (parsedState?.stamp === stamp) return structuredClone(parsedState.state);
  const text = fs.readFileSync(p, "utf8");
  let raw: unknown;
  let parseError: unknown = null;
  try {
    // json-ok: this module wrote the file (saveGlobalSyncState); migrateLoadedState upgrades older shapes, a non-object file is moved aside
    raw = JSON.parse(text) as unknown;
  } catch (e) {
    parseError = e;
  }
  if (parseError != null || !raw || typeof raw !== "object" || Array.isArray(raw)) {
    // Corrupt state file (not JSON, or not a JSON object): keep the evidence aside, say so, and
    // start fresh (sources re-sync as "never synced"). If it cannot be moved aside this throws:
    // the next save would overwrite the only copy.
    const aside = `${p}.corrupt-${new Date().toISOString().replace(/[:.]/g, "-")}`;
    fs.renameSync(p, aside);
    console.error(
      `[global-sync] corrupt state file ${p} — moved aside to ${aside}; starting with empty state`,
      parseError ?? "not a JSON object"
    );
    insertAppMessage(
      "notification",
      "Sync state file was corrupt",
      `The global sync's state file could not be read and was moved aside as ${path.basename(aside)}. ` +
        `The state starts empty: every source syncs again as never synced.`
    );
    return {};
  }
  const state = migrateLoadedState(raw as GlobalSyncStateFile);
  parsedState = { stamp, state: structuredClone(state) };
  return state;
}

export function saveGlobalSyncState(state: GlobalSyncStateFile): void {
  const p = globalSyncStatePath();
  parsedState = null;
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(state, null, 2) + "\n", "utf8");
}

/**
 * Save what a run changed in its copy of the state since it loaded it (`before`), onto the state as it
 * is now: a goals read (`fintualGoalsApply.ts`) may have been applied while the run waited on the network.
 */
export function saveGlobalSyncStateChanges(before: GlobalSyncStateFile, after: GlobalSyncStateFile): void {
  const { userForcedStale: forcedBefore = [], ...was } = before;
  const { userForcedStale: forcedAfter = [], ...is } = after;
  const changed = Object.fromEntries(
    [...new Set([...Object.keys(was), ...Object.keys(is)])].map((k) => k as keyof typeof is).filter((k) => is[k] !== was[k]).map((k) => [k, is[k]])
  );
  const now = loadGlobalSyncState();
  const forced = new Set(now.userForcedStale ?? []);
  for (const s of forcedBefore) if (!forcedAfter.includes(s)) forced.delete(s);
  for (const s of forcedAfter) if (!forcedBefore.includes(s)) forced.add(s);
  const { userForcedStale: _replaced, ...rest } = now;
  saveGlobalSyncState({ ...rest, ...changed, ...(forced.size > 0 ? { userForcedStale: [...forced] } : {}) });
}
