import { assertValuationCurrency } from "./valuationValue.js";
import { fetchFxPairsSync } from "./fxPairsSync.js";
import { invalidateMarketDataAggregations } from "./cacheRegistry.js";
/**
 * Orchestrates external syncs with Chile-time rules:
 * - AFP UNO (Fondo A): the Superintendencia's official valor cuota, day D's value due from 19:00 Chile
 *   on the next business day and shown from that day (`afpUnoOfficialSync.ts`).
 * - Fintual goals: from 18:00 America/Santiago on business days and the last day of each non-business block
 *   (weekends/holidays); `as_of` is the fund publish date (may forward-publish before the block ends).
 * - USD / EUR (Banco Central BDE): reference dólar/euro observado in `fx_daily_bcentral` / `eur_daily`.
 * - Yahoo CLP=X → `fx_daily` (canonical USD/CLP for conversions): the day's close at the fx day end,
 *   17:05 New York on weekdays, write-once (`yahoo_fx_usd`; `forexDay.ts`).
 * - NYSE stocks (SPY, VEA): Yahoo EOD after 16:05 ET on NYSE trading days (`stocks_nyse`).
 * - Every other exchange (`MARKET_EOD_SOURCES`: Santiago, London, …): Yahoo EOD from its session's
 *   close plus its lag on its own trading days (`stocks_<market>`).
 * - Crypto (BTC, ETH): CoinGecko daily USD from 23:55 Chile (`crypto_eod`).
 * - UF / UTM / IPC (BDE GetSeries + SII UF gap-fill): from the 9th when DB lacks forward publication through end of next month.
 * - Without Banco Central credentials: UF, UTM, the official IPC and the dólar observado from the SII's tables (`sii_uf`, `sii_utm`,
 *   `sii_ipc`, `sii_observado`; `siiUfUtmSync.ts`, `siiObservadoSync.ts`), the whole history into an empty table; the euro and
 *   the IPC index are not read.
 *
 * Env: `BCENTRAL_EMAIL`, `BCENTRAL_PASSWORD`, Fintual vars (see `fintualApiLib.ts`), AFP account.
 *
 * Usage (repo root):
 *   npm run sync:all -w nw-tracker-server
 *   npm run sync:all -w nw-tracker-server -- --dry-run
 *   npm run sync:all -w nw-tracker-server -- --force-sbif
 *   npm run sync:all -w nw-tracker-server -- --force
 */
import "./db.js";
import {
  sbifMonthlyPublicationEndYmd,
  isSbifUfCoverageComplete,
  isSbifUtmCoverageComplete,
  compareYearMonth,
} from "./sbifMonthlyPublication.js";
import { fetchSiiUfAfterDate } from "./ufSiiSync.js";
import { syncSiiUf, syncSiiUtm, syncSiiOfficialIpc } from "./siiUfUtmSync.js";
import { syncSiiObservado } from "./siiObservadoSync.js";
import { chileCalendarAddDays, chileWallClockNow, type ChileWallClock } from "./chileDate.js";
import { db } from "./db.js";
import { fetchSiiOfficialIpcYear, maxOfficialIpcMonth, writeOfficialIpcMonths } from "./siiOfficialIpc.js";
import {
  isCryptoEodStale,
  isSbifMonthlyStale,
  isStocksNyseStale,
  isStocksMarketStale,
  isUserForcedSyncSourceStale,
  staleSyncSources,
  type GlobalSyncSource,
} from "./globalSyncStale.js";
import {
  prepareSyncStepIfStale,
  recordSyncSourceAttempt,
  runSyncStep,
  runSyncStepIfStale,
  syncErrorMessage,
  takeSyncStepOutcomes,
  writePreparedSyncSteps,
  type PreparedSyncStep,
  type SyncStepWrite,
} from "./globalSyncStep.js";
import { recordSyncSourceOutcomes, SYNC_ALL_LABEL, SYNC_ALL_SOURCE, type SyncSourceOutcome } from "./syncSourceFailures.js";
import { raiseConditionOnce, resolveAppMessages } from "./appMessages.js";
import { CMF_RN_CROSS_CHECK_MAX_GAP_DAYS, syncCmfRnPortfolio } from "./cmfRnPortfolioSync.js";
import { isSbifUfStale, isSbifUtmStale } from "./sbifMonthlyPublication.js";
import { isChileBusinessDay } from "./marketHolidays.js";
import {
  fintualEveningPollClock,
  fintualPollDayStillUnresolved,
  fintualPriorEveningUnresolved,
  isFintualFundPublishDay,
  priorFintualPublishYmd,
} from "./fintualPublishDate.js";
import {
  formatSyncClp,
  formatSyncFxRate,
  formatSyncClose,
  insertSyncRunLog,
  formatSyncUfRate,
  formatSyncIndex,
  equityEodSyncFieldChange,
  type SyncFieldChange,
  type SyncRunLogOptions,
  type SyncStepError,
  type SyncStepNote,
} from "./syncRunLog.js";
import {
  loadGlobalSyncState,
  fintualValuationStateFingerprint,
  saveGlobalSyncState,
  type GlobalSyncStateFile,
} from "./globalSyncState.js";
import { portfolioStartYmd } from "./portfolioStart.js";
import { afpUnoOfficialSyncRunner } from "./afpUnoOfficialSync.js";
import { latestFundUnitRowOnOrBefore, upsertAfpSpotValuationWithExplicitPx } from "./afpUnoValuation.js";
import { listFollowedAfpFundAccounts, type AfpFundAccount } from "./afpAccounts.js";
import { afpDisplaySeriesKey } from "./afpUnoSeries.js";
import { cuotaLedgerDisplayTicker } from "./cuotaLedgerAccounts.js";
import { fetchAfcCicFromSp } from "./afcCicSeries.js";
import {
  loadGoalIdOverrides,
  loadRootDotenv,
  matchGoalToImportNotes,
  writeGoalsSnapshot,
} from "./fintualApiLib.js";
import {
  applyFintualGoalsSnapshotToDb,
  cleanupUnreconciledFintualCertFundUnitsForPoll,
  collectFintualGoalValuationChanges,
  fintualEveningCatchUpComplete,
  fintualMappedGoalsApiSignature,
  resolveFintualGoalApplyAccount,
  fintualNavUnchangedSinceLastApply,
  fintualSnapshotMatchesDb,
  markFintualAppliedFromPoll,
  markFintualEveningSettledWhenCurrent,
  pickFintualApplySnapshot,
  priorAccountValuation,
  syncFintualFundUnitsFromResolutions,
} from "./fintualApplyShared.js";
import { settleFintualLoginCondition } from "./fintualSignInCondition.js";
import { readFintualGoals } from "./fintualWebGoals.js";
import { fintualCertGoalImportKeyById } from "./fintualCertV2.js";
import { writeFintualGoalNavs } from "./fintualGoalNavs.js";
import { discoverFintualGoals } from "./fintualGoalDiscovery.js";
import { learnFintualGoalName } from "./fintualNamedGoals.js";
import { recordFintualGoalChecks } from "./fintualGoalChecks.js";
import {
  fintualCertV2AnyHeldFundMissingDayRow,
  fintualCertV2PollReconciled,
  fintualMorningCarryPerFundUnresolved,
} from "./fintualCertV2Reconcile.js";
import {
  clearFintualRealAssetNavCaches,
  describeFintualGoalResolution,
  resolveFintualGoalNavs,
} from "./fintualRealAssetNav.js";
import {
  FINTUAL_PUBLIC_SERIE_VERIFY_WINDOW_DAYS,
  fintualOfficialSerieCorrectionErrors,
  fintualOfficialSerieSyncChanges,
  verifyFintualSeriesAgainstOfficialPrices,
} from "./fintualPublicSeriePrice.js";
import {
  RN_COMPOSITION_SELF_CHECK_ERROR_BP,
  syncRiskyNorrisComposition,
} from "./fintualRiskyNorrisComposition.js";
import { loadBcentralCredentials, type BcentralCredentials } from "./bcentralCredentials.js";
import {
  fetchDolarAfterDate,
  fetchEuroAfterDate,
  fetchIpcFoodMonthsVerified,
  fetchIpcMonthsVerified,
  fetchUfAfterDate,
  fetchUtmAfterMonth,
  isBcentralNoDataError,
} from "./bcentralApi.js";
import { isSbifApiInBackoff, sbifApiBackoffRemainingMs } from "./sbifApiGate.js";
import { BCENTRAL_IPC_FOOD_FIRST_MONTH, IPC_FOOD_DIVISION } from "./bcentralSeries.js";
import {
  maxEurDateOnOrBefore,
  maxFxBcentralDateOnOrBefore,
  maxFxDateOnOrBefore,
  maxUfDate,
  maxIpcDivisionMonth,
  maxIpcMonthParts,
  maxUtmMonthParts,
  upsertEurRows,
  writeOfficialObservadoRows,
  upsertUfRows,
  upsertUtmRows,
  writeVerifiedIpcDivisionRows,
  writeVerifiedIpcRows,
} from "./sbifSyncDb.js";
import {
  listWatchlistNyseTickersForEodSync,
  listWatchlistMarketTickersForEodSync,
} from "./watchlist.js";
import {
  EQUITY_CRYPTO_TICKERS,
  equityEodCryptoStateYmd,
  equityEodNyseStateYmd,
  equityNyseEodSettledSessionYmd,
  cryptoEodChangeLogDates,
  cryptoEodDueUtcYmd,
  fetchCryptoEodSync,
  fetchStocksNyseSync,
  fetchStocksMarketSync,
  describeEquityNyseEodSyncNote,
  type EquityEodSyncResult,
} from "./equityEodSync.js";
import {
  fetchYahooFxUsdSync,
  yahooFxUsdCaughtUp,
  yahooFxUsdSyncDue,
  isYahooFxUsdStale,
} from "./fxYahooEodSync.js";
import { storeInferredBidAskOfPaymentDays } from "./fxBidAskGaps.js";
import type { SyncChangeGroup } from "./syncRunLog.js";
import type { MarketId } from "./marketSession.js";
import { MARKET_EOD_SOURCES, type MarketEodSource } from "./syncSourceIds.js";
let syncDryRun = process.argv.includes("--dry-run");
const FORCE_SBIF = process.argv.includes("--force-sbif");
const FORCE = process.argv.includes("--force");
const STRICT_FINTUAL = process.argv.includes("--strict-fintual");

function monthBeforeCalendar(y: number, m: number): { y: number; m: number } {
  if (m <= 1) return { y: y - 1, m: 12 };
  return { y, m: m - 1 };
}

function parseYmdParts(ymd: string): { y: number; m: number } {
  const [ys, ms] = ymd.split("-");
  return { y: parseInt(ys!, 10), m: parseInt(ms!, 10) };
}

function latestEquityEodRow(
  ticker: string
): { trade_date: string; close: number } | null {
  const row = db
    .prepare(
      `SELECT trade_date, close FROM equity_daily WHERE ticker = ? ORDER BY trade_date DESC LIMIT 1`
    )
    .get(ticker) as { trade_date: string; close: number } | undefined;
  if (row?.close == null || !Number.isFinite(row.close)) return null;
  return { trade_date: row.trade_date, close: row.close };
}

function equityEodCloseOnDate(ticker: string, tradeDate: string): number | null {
  const row = db
    .prepare(
      `SELECT close FROM equity_daily WHERE ticker = ? AND trade_date = ?`
    )
    .get(ticker, tradeDate) as { close: number } | undefined;
  if (row?.close == null || !Number.isFinite(row.close)) return null;
  return row.close;
}

function fxBcentralClpPerUsdAt(date: string): number | null {
  const row = db
    .prepare(`SELECT clp_per_usd FROM fx_daily_bcentral WHERE date = ?`)
    .get(date) as { clp_per_usd: number } | undefined;
  const v = row?.clp_per_usd;
  return v != null && Number.isFinite(v) ? v : null;
}

function fxBcentralClpPerUsdOnOrBefore(date: string): number | null {
  const row = db
    .prepare(`SELECT clp_per_usd FROM fx_daily_bcentral WHERE date <= ? ORDER BY date DESC LIMIT 1`)
    .get(date) as { clp_per_usd: number } | undefined;
  const v = row?.clp_per_usd;
  return v != null && Number.isFinite(v) ? v : null;
}

function fxClpPerUsdAt(date: string): number | null {
  const row = db
    .prepare(`SELECT clp_per_usd FROM fx_daily WHERE date = ?`)
    .get(date) as { clp_per_usd: number } | undefined;
  const v = row?.clp_per_usd;
  return v != null && Number.isFinite(v) ? v : null;
}

function ufClpAt(date: string): number | null {
  const row = db
    .prepare(`SELECT clp_per_uf FROM uf_daily WHERE date = ?`)
    .get(date) as { clp_per_uf: number } | undefined;
  const v = row?.clp_per_uf;
  return v != null && Number.isFinite(v) ? v : null;
}

function fxClpPerUsdOnOrBefore(date: string): number | null {
  const row = db
    .prepare(`SELECT clp_per_usd FROM fx_daily WHERE date <= ? ORDER BY date DESC LIMIT 1`)
    .get(date) as { clp_per_usd: number } | undefined;
  const v = row?.clp_per_usd;
  return v != null && Number.isFinite(v) ? v : null;
}

function eurClpPerEurAt(date: string): number | null {
  const row = db
    .prepare(`SELECT clp_per_eur FROM eur_daily WHERE date = ?`)
    .get(date) as { clp_per_eur: number } | undefined;
  const v = row?.clp_per_eur;
  return v != null && Number.isFinite(v) ? v : null;
}

function eurClpPerEurOnOrBefore(date: string): number | null {
  const row = db
    .prepare(`SELECT clp_per_eur FROM eur_daily WHERE date <= ? ORDER BY date DESC LIMIT 1`)
    .get(date) as { clp_per_eur: number } | undefined;
  const v = row?.clp_per_eur;
  return v != null && Number.isFinite(v) ? v : null;
}

function maxFxBcentralDateAfterUpsert(cl: ChileWallClock): string | null {
  return maxFxBcentralDateOnOrBefore(cl.ymd);
}

function maxFxDateAfterUpsert(cl: ChileWallClock): string | null {
  return maxFxDateOnOrBefore(cl.ymd);
}

function maxEurDateAfterUpsert(cl: ChileWallClock): string | null {
  return maxEurDateOnOrBefore(cl.ymd);
}

/**
 * The valor cuota of every AFP fund held, from the Superintendencia de Pensiones — AFP UNO's own API on
 * the hosted demo, `afpUnoOfficialSource` (`afpUnoOfficialSync.ts`):
 * stores the official values, re-derives the held funds' display rows and stamps each account's
 * valuation of today at the value shown today. A restated value is replaced and noted.
 */
async function fetchAfpUno(
  cl: ReturnType<typeof chileWallClockNow>,
  state: GlobalSyncStateFile,
  changes: SyncFieldChange[],
  notes: SyncStepNote[]
): Promise<SyncStepWrite> {
  const accounts = listFollowedAfpFundAccounts();
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), 60_000);
  let write;
  try {
    write = await afpUnoOfficialSyncRunner()({ cl, dryRun: syncDryRun, signal: ac.signal });
  } finally {
    clearTimeout(t);
  }
  return () => {
    const r = write();
    if (!syncDryRun) {
      state.afpUnoLastCheckedAt = new Date().toISOString();
      state.afpUnoLastPublishedYmd = r.published_ymd;
    }
    for (const f of r.funds) {
      const step = `AFP ${cuotaLedgerDisplayTicker("afp", afpDisplaySeriesKey(f.afp, f.fund))}`;
      for (const x of f.official_restated) {
        notes.push({ step, message: `official ${x.day} restated: ${formatSyncClose(x.previous)} → ${formatSyncClose(x.next)}` });
      }
      for (const x of f.display_restated) {
        notes.push({ step, message: `shown ${x.day} restated: ${formatSyncClose(x.previous)} → ${formatSyncClose(x.next)}` });
      }
    }
    for (const account of accounts) stampAfpValuation(account, cl.ymd, changes);
    console.log(
      `sync: AFP — years=[${r.years.join(", ")}] published=${r.published_ymd} ${r.funds.map((f) => `${f.afp}-${f.fund} display_written=${f.display_written}`).join(" ")} (${syncDryRun ? "dry-run" : "ok"})`
    );
  };
}

/** One account's valuation of the day at the valor cuota its series shows, and the change it makes. */
function stampAfpValuation(account: AfpFundAccount, ymd: string, changes: SyncFieldChange[]): void {
  const ticker = cuotaLedgerDisplayTicker("afp", account.seriesKey);
  const shown = latestFundUnitRowOnOrBefore(account.seriesKey, ymd);
  if (!shown) throw new Error(`sync: AFP ${ticker} — no valor cuota shown on or before today`);
  const prevVal = db
    .prepare(`SELECT value AS value_clp, currency FROM valuations WHERE account_id = ? AND as_of_date = ?`)
    .get(account.accountId, ymd) as { value_clp: number; currency: string } | undefined;
  if (prevVal) assertValuationCurrency(prevVal.currency, "clp", "globalSyncAll afp valuation");
  const marked = upsertAfpSpotValuationWithExplicitPx({ accountId: account.accountId, asOfYmd: ymd, px: shown.unit_value, dryRun: syncDryRun });
  const prevRounded = prevVal?.value_clp != null ? Math.round(prevVal.value_clp) : null;
  const nextRounded = marked?.value_clp != null ? Math.round(marked.value_clp) : null;
  if (nextRounded != null && (prevRounded == null || Math.abs(prevRounded - nextRounded) > 1)) {
    const prior = priorAccountValuation(account.accountId, ymd);
    changes.push({
      group: "afp",
      label: `AFP ${ticker}`,
      oldValue: prior != null ? formatSyncClp(Math.round(prior.value_clp)) : "—",
      newValue: formatSyncClp(nextRounded),
      oldDate: prior?.as_of_date ?? null,
      newDate: ymd,
    });
  }
}

/** Every series' stored value on a day, as one comparable string. */
function fundUnitValuesOnDay(ymd: string): string {
  const rows = db
    .prepare(`SELECT series_key, unit_value FROM fund_unit_daily WHERE day = ? ORDER BY series_key`)
    .all(ymd) as { series_key: string; unit_value: number }[];
  return rows.map((r) => `${r.series_key}:${r.unit_value}`).join("|");
}

/** The signed-in half of the goals poll: the goals, and each tracked one's valuation. Writes only what discovery does. */
async function readFintualGoalValues(pollCl: ChileWallClock, overrides: Record<string, string>, notes: SyncStepNote[]) {
  const { goals, notValued } = await readFintualGoals();
  for (const message of notValued) notes.push({ step: "Fintual", message });
  // A goal is tracked by its id alone (`fintual_goals`). One the app does not track is named in
  // the step's notes and left out of the poll — never priced onto an account by its name.
  const untracked = goals.filter((g) => fintualCertGoalImportKeyById(g.id) == null);
  if (!syncDryRun) for (const g of goals) learnFintualGoalName(g.id, g.name, "goals_read");
  // It is declared once its price proves its serie (`fintualGoalDiscovery.ts`), and valued from
  // the next poll on.
  for (const message of await discoverFintualGoals(untracked, { dryRun: syncDryRun })) notes.push({ step: "Fintual", message });
  const rowsWithMatch = goals
    .filter((g) => fintualCertGoalImportKeyById(g.id) != null)
    .map((g) => ({ ...g, matchedNotes: matchGoalToImportNotes(g.id, g.name, overrides) }));
  try {
    return { rowsWithMatch, ...(await resolveFintualGoalNavs(rowsWithMatch, pollCl)) };
  } finally {
    clearFintualRealAssetNavCaches();
  }
}

async function runFintual(
  cl: ReturnType<typeof chileWallClockNow>,
  state: GlobalSyncStateFile,
  changes: SyncFieldChange[],
  notes: SyncStepNote[]
): Promise<{ pending: boolean; fintualNoChange?: boolean; polled?: boolean; readError?: unknown }> {
  // Pre-18:00 polls happen only as carries: an unresolved prior evening (sig/publish based), a
  // held fund whose publish-day bar is still missing (late publisher — invisible to sig checks),
  // or the user forcing the source stale from the UI («Marcar desactualizado» must always poll).
  const userForcedPreEvening = cl.hour < 18 && isUserForcedSyncSourceStale(state, "fintual");
  const carryOverMorning =
    fintualPriorEveningUnresolved(cl, state) ||
    fintualMorningCarryPerFundUnresolved(cl, state) ||
    userForcedPreEvening;
  if (cl.hour < 18 && !carryOverMorning) {
    console.log(`sync: Fintual — skip (before 18:00 Chile; now ${cl.hour}:${String(cl.minute).padStart(2, "0")}).`);
    return { pending: false };
  }
  const carryPollYmd = carryOverMorning
    ? state.fintualLastCheckYmd ?? priorFintualPublishYmd(cl.ymd) ?? undefined
    : undefined;
  const pollCl: ChileWallClock =
    carryOverMorning && cl.hour < 18 && carryPollYmd
      ? fintualEveningPollClock(cl, carryPollYmd)
      : cl;
  if (
    !FORCE &&
    !carryOverMorning &&
    !isChileBusinessDay(cl.ymd) &&
    !isFintualFundPublishDay(cl.ymd)
  ) {
    console.log(`sync: Fintual — skip (Chile non-business day ${cl.ymd}).`);
    return { pending: false };
  }

  const overrides = loadGoalIdOverrides();
  let read;
  try {
    read = await readFintualGoalValues(pollCl, overrides, notes);
  } catch (e) {
    settleFintualLoginCondition({ error: e }, syncDryRun);
    console.warn(`sync: Fintual — goals not read: ${e instanceof Error ? e.message : e}`);
    // The step fails once the public serie check (which needs no login) has run.
    return { pending: false, polled: true, readError: e };
  }
  settleFintualLoginCondition("read", syncDryRun);
  const { rowsWithMatch, resolutions, publishYmd } = read;
  for (const r of resolutions) {
    const line = describeFintualGoalResolution(r);
    if (line) console.log(`sync: Fintual — ${line}`);
  }
  // S6: the same figures judged per goal and Chile day; two days of one difference notify.
  if (!syncDryRun) {
    for (const v of recordFintualGoalChecks(resolutions, cl.ymd)) {
      if (v.status === "mismatch") {
        console.log(`sync: Fintual — ${v.goal_name}: ${v.check} differs by ${v.diff} (day ${v.streak}${v.notified ? ", notified" : ""})`);
      }
    }
  }
  // An older closure day than the one already applied (2026-11-24 23:20: 11-22 after 11-23) is
  // a statement about that older day only: its cuotas are written under it, and neither the
  // goals snapshot nor the publish / applied markers follow Fintual backwards — they feed the
  // settled, stale and reconcile checks, which would then read a day that is behind the series.
  // The source stays stale, so the poll keeps asking for the day it is waiting on.
  const appliedPublishYmd = state.fintualLastAppliedPublishYmd;
  if (appliedPublishYmd != null && publishYmd < appliedPublishYmd) {
    const before = fundUnitValuesOnDay(publishYmd);
    syncFintualFundUnitsFromResolutions(resolutions, publishYmd, syncDryRun);
    const changed = fundUnitValuesOnDay(publishYmd) !== before;
    if (changed && !syncDryRun) invalidateMarketDataAggregations();
    console.log(
      `sync: Fintual — closure day ${publishYmd} is older than the applied ${appliedPublishYmd}; its cuotas ${changed ? "changed and were rewritten" : "are unchanged"}, sync state kept.`
    );
    return { pending: true, polled: true };
  }

  const appliedRows = resolutions.map((r) => r.row);
  const picked = pickFintualApplySnapshot(appliedRows, overrides, pollCl, state, publishYmd);
  const snap = picked.snap;
  // The snapshot's `fetchedAt` feeds the publisher-lag rule: a dry run must not move it.
  if (!syncDryRun) writeGoalsSnapshot(snap);

  const sig = fintualMappedGoalsApiSignature(resolutions);
  // Per-fund term: sig/publish-date equality cannot see a held fund whose publish-day bar is
  // still missing (late publisher) — keep the carry day pinned until the bar lands (the write
  // happens below in this same run when the API has the price by now).
  const stillUnresolved =
    carryPollYmd != null &&
    cl.hour < 18 &&
    (fintualPollDayStillUnresolved(carryPollYmd, publishYmd, state, sig) ||
      fintualCertV2AnyHeldFundMissingDayRow(publishYmd));
  state.fintualLastPublishYmd = publishYmd;
  state.fintualLastCheckSig = sig;
  state.fintualLastCheckYmd = stillUnresolved ? carryPollYmd : cl.ymd;
  // The goals NAV the signature carries, as a value: valuation and the reconcile checks read it
  // from the database (`fintualGoalNavs.ts`); the signature stays scheduling state.
  if (!syncDryRun) {
    writeFintualGoalNavs(
      state.fintualLastCheckYmd,
      resolutions.map((r) => ({
        goalId: String(r.row.id),
        accountId: resolveFintualGoalApplyAccount(r.row).accountId,
        navClp: r.goalsApiNavClp,
      }))
    );
  }
  if (!stillUnresolved && carryPollYmd && !syncDryRun) {
    state.fintualEveningSettledYmd = carryPollYmd;
  }

  if (
    state.fintualLastAppliedPublishYmd != null &&
    publishYmd !== state.fintualLastAppliedPublishYmd &&
    state.fintualEveningSettledYmd === cl.ymd
  ) {
    delete state.fintualEveningSettledYmd;
  }

  const anyMapped = snap.goals.some(
    (g) => g.matchedNotes || fintualCertGoalImportKeyById(String(g.id))
  );
  const fintualLogChanges = collectFintualGoalValuationChanges(snap, resolutions);
  const unreconciledRemoved = cleanupUnreconciledFintualCertFundUnitsForPoll(
    snap.asOfDate,
    resolutions,
    syncDryRun
  );
  if (unreconciledRemoved > 0) {
    console.log(
      `sync: Fintual — removed ${unreconciledRemoved} unreconciled inferred fund_unit row(s) for ${snap.asOfDate}.`
    );
  }

  if (fintualNavUnchangedSinceLastApply(sig, state, publishYmd)) {
    // A late-publishing fund can land its cuota while the goals NAV endpoint still serves the
    // prior day's totals (both lag independently): the sig is unchanged but the publish-day bar
    // is missing. Write it now, or the poll loop would spin without ever recording the price.
    if (fintualCertV2AnyHeldFundMissingDayRow(snap.asOfDate)) {
      const recorded = syncFintualFundUnitsFromResolutions(resolutions, snap.asOfDate, syncDryRun);
      if (recorded > 0) {
        if (!syncDryRun) invalidateMarketDataAggregations();
        console.log(
          `sync: Fintual — late publish: recorded ${recorded} fund unit value(s) for ${snap.asOfDate}.`
        );
      }
    }
    if (fintualSnapshotMatchesDb(snap, resolutions)) {
      markFintualEveningSettledWhenCurrent(state, pollCl, snap, syncDryRun, resolutions);
    }
    console.log(
      "sync: Fintual — API NAV unchanged since last apply; skip DB write (valuations already current)."
    );
    if (STRICT_FINTUAL) {
      const hasMapped = snap.goals.some((g) => g.matchedNotes);
      if (hasMapped) {
        throw new Error("--strict-fintual: no valuation update applied");
      }
    }
    return {
      pending: true,
      fintualNoChange: anyMapped,
      polled: true,
    };
  }

  syncFintualFundUnitsFromResolutions(resolutions, snap.asOfDate, syncDryRun);
  const unreconciledAfterSync = cleanupUnreconciledFintualCertFundUnitsForPoll(
    snap.asOfDate,
    resolutions,
    syncDryRun
  );
  if (unreconciledAfterSync > 0) {
    console.log(
      `sync: Fintual — removed ${unreconciledAfterSync} unreconciled inferred fund_unit row(s) after apply.`
    );
  }

  if (fintualSnapshotMatchesDb(snap, resolutions)) {
    changes.push(...fintualLogChanges);
    markFintualAppliedFromPoll(state, cl, publishYmd, sig, syncDryRun);
    markFintualEveningSettledWhenCurrent(state, pollCl, snap, syncDryRun, resolutions);
    if (
      !syncDryRun &&
      fintualEveningCatchUpComplete(rowsWithMatch, overrides, pollCl, publishYmd) &&
      fintualCertV2PollReconciled(snap.asOfDate)
    ) {
      state.fintualEveningSettledYmd = pollCl.ymd;
    }
    console.log(
      `sync: Fintual — valuations already match API for publish ${publishYmd}; no DB update needed.`
    );
    if (STRICT_FINTUAL) {
      const hasMapped = snap.goals.some((g) => g.matchedNotes);
      if (hasMapped) {
        throw new Error("--strict-fintual: no valuation update applied");
      }
    }
    return {
      pending: true,
      fintualNoChange: anyMapped && fintualLogChanges.length === 0,
      polled: true,
    };
  }

  const { applied, skipped, changes: fintualChanges } = applyFintualGoalsSnapshotToDb(
    snap,
    syncDryRun,
    { logChanges: fintualLogChanges }
  );
  changes.push(...fintualChanges);
  if (!syncDryRun) {
    markFintualAppliedFromPoll(state, cl, publishYmd, sig, syncDryRun);
    markFintualEveningSettledWhenCurrent(state, pollCl, snap, syncDryRun, resolutions);
    if (
      fintualEveningCatchUpComplete(rowsWithMatch, overrides, pollCl, publishYmd) &&
      fintualCertV2PollReconciled(snap.asOfDate)
    ) {
      state.fintualEveningSettledYmd = pollCl.ymd;
    }
  }
  const pollNote = publishYmd !== pollCl.ymd ? ` (poll ${cl.ymd})` : "";
  console.log(
    `sync: Fintual — applied ${applied}, skipped ${skipped} for as_of=${snap.asOfDate}${pollNote} (${syncDryRun ? "dry-run" : "ok"})`
  );
  return {
    pending: false,
    fintualNoChange: anyMapped && fintualChanges.length === 0,
    polled: true,
  };
}

/**
 * Next-day verification of every Fintual serie against the OFFICIAL public prices (see
 * `fintualPublicSeriePrice.ts`): fills days no poll wrote, replaces carry placeholders and
 * corrects a wrong bar — loudly, as a step error, since a correction means the evening
 * derivation was wrong. A fetch failure throws: it is a failed attempt of the
 * `fintual_official_serie` source (whichever step ran the check), never a silent skip, and it does
 * not undo the goals poll that just ran. Runs after every goals poll (the endpoint publishes
 * day D on D+1, so the evening poll of D+1 is where D gets confirmed) and, when placeholder
 * rows (stand-ins, carries) are still waiting, from the `fintual_official_serie` source — the
 * only thing that heals them over a weekend, when no goals poll is due.
 */
async function runFintualOfficialSeriesCheck(
  cl: ChileWallClock,
  state: GlobalSyncStateFile,
  changes: SyncFieldChange[],
  errors: SyncStepError[]
): Promise<void> {
  const fromYmd = chileCalendarAddDays(cl.ymd, -FINTUAL_PUBLIC_SERIE_VERIFY_WINDOW_DAYS);
  // Stamped before the fetch so a failed check is retried by the dedicated source after
  // `FINTUAL_OFFICIAL_SERIE_RECHECK_MS`, not on every 15-minute scheduler tick.
  if (!syncDryRun) state.fintualOfficialSerieLastCheckedAt = new Date().toISOString();
  let results;
  try {
    results = await verifyFintualSeriesAgainstOfficialPrices({ fromYmd, toYmd: cl.ymd, dryRun: syncDryRun });
  } catch (e) {
    throw new Error(`official serie price check failed: ${syncErrorMessage(e)}`, { cause: e });
  }
  const checked = results.reduce((n, r) => n + r.checked, 0);
  const written = results.reduce((n, r) => n + r.rows.length, 0);
  console.log(
    `sync: Fintual — official serie prices ${fromYmd}..${cl.ymd}: ${checked} day(s) checked, ${written} bar(s) written${syncDryRun ? " (dry-run)" : ""}.`
  );
  if (written === 0) return;
  changes.push(...fintualOfficialSerieSyncChanges(results));
  errors.push(...fintualOfficialSerieCorrectionErrors(results));
  if (!syncDryRun) invalidateMarketDataAggregations();
}


function markSbifObservedFxSuccess(state: GlobalSyncStateFile, kind: "usd" | "eur"): void { // convention-ok: Banco Central's observado sync publishes the dollar and the euro
  if (kind === "usd") delete state.sbifUsdLastErrorAt;
  else delete state.sbifEurLastErrorAt;
}

function markSbifObservedFxError(state: GlobalSyncStateFile, kind: "usd" | "eur"): void { // convention-ok: Banco Central's observado sync publishes the dollar and the euro
  const at = new Date().toISOString();
  if (kind === "usd") state.sbifUsdLastErrorAt = at;
  else state.sbifEurLastErrorAt = at;
}

/** After a failed/blocked SBIF call, later steps are not attempted — record that in the sync log. */
function skipSbifStepForBackoff(
  step: string,
  kind: "usd" | "eur", // convention-ok: Banco Central's observado sync publishes the dollar and the euro
  state: GlobalSyncStateFile,
  notes: SyncStepNote[]
): boolean {
  if (!isSbifApiInBackoff()) return false;
  const sec = Math.ceil(sbifApiBackoffRemainingMs() / 1000);
  const message = `skipped (API backoff, ${sec}s remaining — prior BCentral request failed or was rate-limited)`;
  console.warn(`sync: ${step} — ${message}`);
  notes.push({ step, message });
  if (!syncDryRun) markSbifObservedFxError(state, kind);
  return true;
}

function pushBcentralFxStepNote(
  notes: SyncStepNote[],
  step: string,
  lastAnchorYmd: string,
  rowsFetched: number,
  rowsUpserted: number,
  cl: ChileWallClock,
  maxDateFn: (cl: ChileWallClock) => string | null
): void {
  const latest = maxDateFn(cl);
  if (rowsUpserted > 0) {
    notes.push({
      step,
      message: `ok — ${rowsUpserted} row(s) upserted (${rowsFetched} from API after ${lastAnchorYmd}); latest in DB on or before today: ${latest ?? "—"}`,
    });
    return;
  }
  if (rowsFetched > 0) {
    notes.push({
      step,
      message: `ok — ${rowsFetched} observation(s) from API but none new in DB (already had through ${lastAnchorYmd}); latest: ${latest ?? "—"}`,
    });
    return;
  }
  notes.push({
    step,
    message: `ok — no new observations after ${lastAnchorYmd} (BCentral has not published later dates yet); latest in DB: ${latest ?? "—"}`,
  });
}

/** `sii_observado`: the dólar observado from the SII's table, on an install with no Banco Central account. */
async function runSiiObservado(cl: ChileWallClock, state: GlobalSyncStateFile, changes: SyncFieldChange[]): Promise<void> {
  const before = maxFxBcentralDateOnOrBefore(cl.ymd);
  const beforeClp = before == null ? null : fxBcentralClpPerUsdAt(before);
  const { added, newest } = await syncSiiObservado(cl, before, { dryRun: syncDryRun });
  if (added > 0 && newest && newest.date !== before) {
    changes.push({
      group: "sii_observado",
      label: "SII dólar observado",
      oldValue: beforeClp != null ? formatSyncFxRate(beforeClp) : "—",
      newValue: formatSyncFxRate(newest.clpPerUsd),
      oldDate: before,
      newDate: newest.date,
    });
  }
  // The table can trail the day due: `isSiiObservadoStale` asks again only after a while.
  if (!syncDryRun) state.siiObservadoLastCheckedAt = new Date().toISOString();
  console.log(`sync: SII dólar observado — ${added} new day(s), through ${newest?.date ?? "none"} (${syncDryRun ? "dry-run" : "ok"})`);
}

async function runSbifUsd(
  cl: ChileWallClock,
  state: GlobalSyncStateFile,
  creds: BcentralCredentials,
  changes: SyncFieldChange[],
  errors: SyncStepError[],
  notes: SyncStepNote[]
): Promise<void> {
  if (skipSbifStepForBackoff("BCentral USD", "usd", state, notes)) return;
  const anchor = portfolioStartYmd();
  const lastFx = maxFxBcentralDateOnOrBefore(cl.ymd) ?? anchor;
  const prevUsdClp = fxBcentralClpPerUsdAt(lastFx) ?? fxBcentralClpPerUsdOnOrBefore(lastFx);

  let fxRows: { date: string; clpPerUsd: number }[] = [];
  try {
    fxRows = await fetchDolarAfterDate(lastFx, creds, cl.ymd);
    markSbifObservedFxSuccess(state, "usd");
  } catch (e) {
    if (isBcentralNoDataError(e)) {
      console.warn(`sync: BCentral USD — no newer series after ${lastFx} (ok if current).`);
      markSbifObservedFxSuccess(state, "usd");
    } else {
      if (!syncDryRun) markSbifObservedFxError(state, "usd");
      throw e;
    }
  }
  const fxN = writeOfficialObservadoRows(
    fxRows.filter((r) => r.date >= anchor && r.date <= cl.ymd),
    "bcentral",
    syncDryRun
  );
  if (fxN > 0) {
    const newest = fxRows[fxRows.length - 1];
    const newUsdClp = newest?.clpPerUsd ?? fxBcentralClpPerUsdOnOrBefore(newest?.date ?? lastFx);
    if (newUsdClp != null) {
      changes.push({
        group: "sbif_usd",
        label: "BCentral USD",
        oldValue: prevUsdClp != null ? formatSyncFxRate(prevUsdClp) : "—",
        newValue: formatSyncFxRate(newUsdClp),
        oldDate: lastFx,
        newDate: newest?.date ?? lastFx,
      });
    }
  }
  pushBcentralFxStepNote(notes, "BCentral USD", lastFx, fxRows.length, fxN, cl, maxFxBcentralDateAfterUpsert);
  console.log(`sync: BCentral USD — ${fxN} row(s) after ${lastFx} (${syncDryRun ? "dry-run" : "ok"})`);
}

/**
 * AFC Fondo de Cesantía (CIC) valor cuota from the Superintendencia de Pensiones' yearly CSV
 * (`afcCicSeries.ts`): re-reads the current year (plus the previous one when its last day is
 * missing) and upserts; a stored value the SP now prints differently is replaced and noted.
 * No account row is written — AFC accounts value live as Σ cuotas × the series.
 */
async function fetchAfcCic(
  cl: ReturnType<typeof chileWallClockNow>,
  state: GlobalSyncStateFile,
  changes: SyncFieldChange[],
  notes: SyncStepNote[]
): Promise<SyncStepWrite> {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), 45_000);
  let write;
  try {
    write = await fetchAfcCicFromSp({ cl, dryRun: syncDryRun, signal: ac.signal });
  } finally {
    clearTimeout(t);
  }
  return () => {
    const r = write();
    if (!syncDryRun) {
      state.afcCicLastCheckedAt = new Date().toISOString();
      if (r.published_ymd) state.afcCicLastPublishedYmd = r.published_ymd;
      else delete state.afcCicLastPublishedYmd;
    }
    const before = r.latest_before;
    const after = r.latest_after;
    if (after && (before == null || after.day !== before.day || Math.abs(after.unit_value - before.unit_value) > 0.00005)) {
      changes.push({
        group: "afc",
        label: "AFC CIC valor cuota",
        oldValue: before ? formatSyncClose(before.unit_value) : "—",
        newValue: formatSyncClose(after.unit_value),
        oldDate: before?.day ?? null,
        newDate: after.day,
      });
    }
    for (const x of r.restated) {
      notes.push({
        step: "AFC CIC",
        message: `restated ${x.day}: ${formatSyncClose(x.previous)} → ${formatSyncClose(x.next)}`,
      });
    }
    console.log(
      `sync: AFC CIC — years=[${r.years.join(", ")}] inserted=${r.inserted} updated=${r.updated} unchanged=${r.unchanged} latest=${after?.day ?? "—"} (${syncDryRun ? "dry-run" : "ok"})`
    );
  };
}

async function fetchFxPairs(notes: SyncStepNote[]): Promise<SyncStepWrite> {
  const write = await fetchFxPairsSync({ dryRun: syncDryRun });
  return () => {
    const result = write();
    for (const p of result.pairs) {
      notes.push({ step: `Yahoo ${p.code.toUpperCase()}`, message: `ok — ${p.inserted} row(s) inserted into fx_rates (write-once); latest ${p.latest ?? "—"}` });
    }
    // The pairs that did not fail are kept.
    return result.failure ?? undefined;
  };
}

async function fetchYahooFxUsd(
  state: GlobalSyncStateFile,
  changes: SyncFieldChange[],
  notes: SyncStepNote[]
): Promise<SyncStepWrite | null> {
  const now = new Date();
  if (!FORCE && !isYahooFxUsdStale({ force: false, now })) {
    console.log("sync: Yahoo USD/CLP — skip (fx day close already in fx_daily).");
    notes.push({ step: "Yahoo USD/CLP", message: "skip — fx day close already in fx_daily" });
    return null;
  }
  const due = yahooFxUsdSyncDue(now);
  const write = await fetchYahooFxUsdSync({ dryRun: syncDryRun, now });
  return () => {
    const beforeDate = maxFxDateOnOrBefore(due);
    const prevRate = beforeDate != null ? fxClpPerUsdAt(beforeDate) ?? fxClpPerUsdOnOrBefore(beforeDate) : null;

    const result = write();
    if (result.skipped) {
      console.log(`sync: Yahoo USD/CLP — skip (${result.skipped})`);
      notes.push({ step: "Yahoo USD/CLP", message: `skip (${result.skipped})` });
      return;
    }
    console.log(
      `sync: Yahoo USD/CLP — ${result.rows} row(s)${result.used_meta_quote ? " (due day from chart quote)" : ""} (${syncDryRun ? "dry-run" : "ok"})`
    );
    notes.push({
      step: "Yahoo USD/CLP",
      message: `ok — ${result.rows} row(s) inserted into fx_daily (write-once); latest on or before today: ${maxFxDateAfterUpsert(chileWallClockNow()) ?? "—"}`,
    });

    if (result.rows > 0 && yahooFxUsdCaughtUp(due)) {
      const newRate = fxClpPerUsdAt(due) ?? fxClpPerUsdOnOrBefore(due);
      if (newRate != null && (prevRate == null || Math.abs(prevRate - newRate) > 1e-6)) {
        changes.push({
          group: "yahoo_fx_usd",
          label: "Yahoo USD/CLP",
          oldValue: prevRate != null ? formatSyncFxRate(prevRate) : "—",
          newValue: formatSyncFxRate(newRate),
          oldDate: beforeDate,
          newDate: due,
        });
      }
    }
  };
}

/** [SBIF euro observado](https://api.sbif.cl/documentacion/Euro.html) — `euro/posteriores/.../dias/...` */
async function runSbifEur(
  cl: ChileWallClock,
  state: GlobalSyncStateFile,
  creds: BcentralCredentials,
  changes: SyncFieldChange[],
  errors: SyncStepError[],
  notes: SyncStepNote[]
): Promise<void> {
  if (skipSbifStepForBackoff("BCentral EUR", "eur", state, notes)) return;
  const anchor = portfolioStartYmd();
  const lastEur = maxEurDateOnOrBefore(cl.ymd) ?? anchor;
  const prevEur = eurClpPerEurAt(lastEur) ?? eurClpPerEurOnOrBefore(lastEur);

  let eurRows: { date: string; clpPerEur: number }[] = [];
  try {
    eurRows = await fetchEuroAfterDate(lastEur, creds, cl.ymd);
    markSbifObservedFxSuccess(state, "eur");
  } catch (e) {
    if (isBcentralNoDataError(e)) {
      console.warn(`sync: BCentral EUR — no newer series after ${lastEur} (ok if current).`);
      markSbifObservedFxSuccess(state, "eur");
    } else {
      if (!syncDryRun) markSbifObservedFxError(state, "eur");
      throw e;
    }
  }
  const eurN = upsertEurRows(
    eurRows.filter((r) => r.date >= anchor && r.date <= cl.ymd),
    syncDryRun
  );
  if (eurN > 0) {
    const newest = eurRows[eurRows.length - 1];
    const newEurClp = newest?.clpPerEur;
    if (newEurClp != null && Number.isFinite(newEurClp)) {
      changes.push({
        group: "sbif_eur",
        label: "BCentral EUR",
        oldValue: prevEur != null ? formatSyncFxRate(prevEur) : "—",
        newValue: formatSyncFxRate(newEurClp),
        oldDate: lastEur,
        newDate: newest?.date ?? lastEur,
      });
    }
  }
  pushBcentralFxStepNote(notes, "BCentral EUR", lastEur, eurRows.length, eurN, cl, maxEurDateAfterUpsert);
  console.log(`sync: BCentral EUR — ${eurN} row(s) after ${lastEur} (${syncDryRun ? "dry-run" : "ok"})`);
}


function applyEquityEodResultsToChanges(
  results: EquityEodSyncResult[],
  eodBefore: Map<string, { trade_date: string; close: number } | null>,
  changes: SyncFieldChange[],
  group: Extract<SyncChangeGroup, "stocks_nyse" | MarketEodSource | "crypto_eod">,
  logPrefix: string,
  opts?: { cryptoDueUtcYmd?: string | null; notes?: SyncStepNote[] }
): void {
  for (const r of results) {
    if (group !== "crypto_eod") {
      const note = describeEquityNyseEodSyncNote(r);
      if (note) opts?.notes?.push({ step: logPrefix, message: note });
    }
    if (r.skipped) {
      console.log(`sync: ${logPrefix} ${r.ticker} — skip (${r.skipped})`);
      continue;
    }
    console.log(`sync: ${logPrefix} ${r.ticker} — ${r.rows} row(s) (${syncDryRun ? "dry-run" : "ok"})`);
    const before = eodBefore.get(r.ticker) ?? null;
    if (group === "crypto_eod" && opts?.cryptoDueUtcYmd) {
      const { oldDate, newDate } = cryptoEodChangeLogDates(opts.cryptoDueUtcYmd);
      const oldClose = equityEodCloseOnDate(r.ticker, oldDate);
      const newClose = equityEodCloseOnDate(r.ticker, newDate);
      if (newClose == null) continue;
      if (oldClose != null && Math.abs(oldClose - newClose) < 1e-8) continue;
      if (
        before != null &&
        before.trade_date === newDate &&
        Math.abs(before.close - newClose) < 1e-8
      ) {
        continue;
      }
      changes.push({
        group,
        label: r.ticker,
        oldValue: oldClose != null ? formatSyncClose(oldClose) : "—",
        newValue: formatSyncClose(newClose),
        oldDate,
        newDate,
      });
      continue;
    }
    const after = latestEquityEodRow(r.ticker);
    const change = equityEodSyncFieldChange(group, r.ticker, before, after);
    if (change) changes.push(change);
  }
}

function snapshotEodBefore(tickers: readonly string[]): Map<string, { trade_date: string; close: number } | null> {
  const m = new Map<string, { trade_date: string; close: number } | null>();
  for (const ticker of tickers) m.set(ticker, latestEquityEodRow(ticker));
  return m;
}

async function fetchStocksNyse(
  state: GlobalSyncStateFile,
  changes: SyncFieldChange[],
  notes: SyncStepNote[]
): Promise<SyncStepWrite | null> {
  const now = new Date();
  if (!FORCE && !isStocksNyseStale(state, { force: false, now })) {
    console.log("sync: NYSE stocks — skip (session EOD already in DB).");
    return null;
  }
  const stockTickers = listWatchlistNyseTickersForEodSync();
  const write = await fetchStocksNyseSync({ dryRun: syncDryRun, now });
  return () => {
    const eodBefore = snapshotEodBefore(stockTickers);
    const results = write();
    applyEquityEodResultsToChanges(results, eodBefore, changes, "stocks_nyse", "NYSE stocks", { notes });
    if (!syncDryRun) {
      const nyseYmd = equityEodNyseStateYmd(now);
      if (nyseYmd) state.equityEodLastNySessionYmd = nyseYmd;
      const settled = equityNyseEodSettledSessionYmd(results, now);
      if (settled != null && (state.equityEodNySettledSessionYmd ?? "") < settled) state.equityEodNySettledSessionYmd = settled;
      state.equityEodNyLastCheckedAt = now.toISOString();
    }
  };
}

async function fetchStocksMarket(
  source: MarketEodSource,
  market: MarketId,
  label: string,
  changes: SyncFieldChange[],
  notes: SyncStepNote[]
): Promise<SyncStepWrite | null> {
  const now = new Date();
  if (!FORCE && !isStocksMarketStale(market, { force: false, now })) {
    console.log(`sync: ${label} — skip (session EOD already in DB).`);
    return null;
  }
  const tickers = listWatchlistMarketTickersForEodSync(market);
  const write = await fetchStocksMarketSync(market, { dryRun: syncDryRun, now });
  return () => {
    const eodBefore = snapshotEodBefore(tickers);
    const results = write();
    applyEquityEodResultsToChanges(results, eodBefore, changes, source, label, { notes });
  };
}

async function fetchCryptoEod(
  cl: ReturnType<typeof chileWallClockNow>,
  state: GlobalSyncStateFile,
  changes: SyncFieldChange[]
): Promise<SyncStepWrite | null> {
  const now = new Date();
  if (!FORCE && !isCryptoEodStale(cl, state, { force: false, now })) {
    console.log("sync: crypto EOD — skip (not stale).");
    return null;
  }
  const dueUtc = cryptoEodDueUtcYmd(cl, now);
  if (dueUtc) console.log(`sync: crypto EOD — due UTC ${dueUtc}.`);
  const write = await fetchCryptoEodSync({ dryRun: syncDryRun, now });
  return () => {
    const eodBefore = snapshotEodBefore(EQUITY_CRYPTO_TICKERS);
    const results = write();
    applyEquityEodResultsToChanges(results, eodBefore, changes, "crypto_eod", "crypto EOD", {
      cryptoDueUtcYmd: dueUtc,
    });
    if (!syncDryRun) {
      const cryptoYmd = equityEodCryptoStateYmd(now);
      if (cryptoYmd) state.equityEodLastCryptoUtcYmd = cryptoYmd;
    }
  };
}

async function runSbifUf(
  cl: ReturnType<typeof chileWallClockNow>,
  creds: BcentralCredentials,
  state: GlobalSyncStateFile,
  changes: SyncFieldChange[]
): Promise<void> {
  const maxBefore = maxUfDate();
  if (!isSbifUfStale(cl, {
    forceSbif: FORCE_SBIF,
    maxUfDate: maxBefore,
  })) {
    console.log("sync: BCentral UF — skip (forward publication already in DB).");
    return;
  }
  const fetchEnd = sbifMonthlyPublicationEndYmd(cl);
  const last = maxBefore ?? portfolioStartYmd();
  let rows: { date: string; clpPerUf: number }[] = [];
  try {
    rows = await fetchUfAfterDate(last, creds, fetchEnd);
  } catch (e) {
    if (isBcentralNoDataError(e)) {
      console.warn(`sync: BCentral UF — no newer series after ${last} through ${fetchEnd}.`);
    } else throw e;
  }
  let n = upsertUfRows(
    rows.map((r) => ({ date: r.date, clpPerUf: r.clpPerUf })),
    syncDryRun
  );

  const afterBcentral = maxUfDate();
  if (!isSbifUfCoverageComplete(afterBcentral, cl)) {
    const siiRows = await fetchSiiUfAfterDate(last, fetchEnd, cl.year);
    const siiN = upsertUfRows(
      siiRows.map((r) => ({ date: r.date, clpPerUf: r.clpPerUf })),
      syncDryRun,
      "sii"
    );
    if (siiN > 0) {
      console.log(`sync: SII UF — ${siiN} row(s) after ${last} through ${fetchEnd}`);
    }
    n += siiN;
    rows = [...rows, ...siiRows].sort((a, b) => a.date.localeCompare(b.date));
  }

  const maxAfter = maxUfDate();
  if (n > 0 && maxAfter) {
    const oldUf = ufClpAt(last);
    const newUf = ufClpAt(maxAfter);
    if (newUf != null) {
      changes.push({
        group: "sbif_uf",
        label: "BCentral UF",
        oldValue: oldUf != null ? formatSyncUfRate(oldUf) : "—",
        newValue: formatSyncUfRate(newUf),
        oldDate: last,
        newDate: maxAfter,
      });
    }
  }
  if (!syncDryRun) {
    state.sbifUfLastSyncYmd = cl.ymd;
    state.sbifUfLastCheckedAt = new Date().toISOString();
    if (isSbifUfCoverageComplete(maxAfter, cl)) {
      state.sbifUfMonth = cl.monthKey;
    }
  }
  console.log(
    `sync: UF — ${n} row(s) after ${last} through ${fetchEnd} (max ${maxAfter ?? "—"}; ${syncDryRun ? "dry-run" : "ok"})`
  );
}

/** `sii_uf`: the UF from the SII's tables, on an install with no Banco Central account. */
async function runSiiUf(cl: ChileWallClock, state: GlobalSyncStateFile, changes: SyncFieldChange[]): Promise<void> {
  const before = maxUfDate();
  const { added, newest } = await syncSiiUf(cl, { dryRun: syncDryRun });
  if (added > 0 && newest.date !== before) {
    const oldUf = before == null ? null : ufClpAt(before);
    changes.push({
      group: "sii_uf",
      label: "SII UF",
      oldValue: oldUf != null ? formatSyncUfRate(oldUf) : "—",
      newValue: formatSyncUfRate(newest.value),
      oldDate: before,
      newDate: newest.date,
    });
  }
  // What `sbifUfPublisherLag` reads: on the 9th, when the month's UF was last asked for.
  if (!syncDryRun) state.sbifUfLastCheckedAt = new Date().toISOString();
  console.log(`sync: SII UF — ${added} new day(s), through ${newest.date} (${syncDryRun ? "dry-run" : "ok"})`);
}

/** `sii_utm`: the UTM from the SII's tables, on an install with no Banco Central account. */
async function runSiiUtm(cl: ChileWallClock, changes: SyncFieldChange[]): Promise<void> {
  const { added, newest } = await syncSiiUtm(cl, { dryRun: syncDryRun });
  if (added > 0) {
    changes.push({
      group: "sii_utm",
      label: "SII UTM",
      oldValue: "—",
      newValue: formatSyncClp(newest.value),
      oldDate: null,
      newDate: newest.date,
    });
  }
  console.log(`sync: SII UTM — ${added} new month(s), through ${newest.date} (${syncDryRun ? "dry-run" : "ok"})`);
}

/** `sii_ipc`: the INE's official IPC variation from the SII's tables, on an install with no Banco Central account. */
async function runSiiIpc(cl: ChileWallClock, changes: SyncFieldChange[]): Promise<void> {
  const { added, newest } = await syncSiiOfficialIpc(cl, maxOfficialIpcMonth(), { dryRun: syncDryRun });
  if (added > 0 && newest) {
    changes.push({
      group: "sii_ipc",
      label: "SII IPC oficial",
      oldValue: "—",
      newValue: `${newest.variationPct}%`,
      oldDate: null,
      newDate: newest.month,
    });
  }
  console.log(`sync: SII IPC oficial — ${added} new month(s), through ${newest?.month ?? "none"} (${syncDryRun ? "dry-run" : "ok"})`);
}

async function runSbifUtm(
  cl: ReturnType<typeof chileWallClockNow>,
  creds: BcentralCredentials,
  state: GlobalSyncStateFile,
  changes: SyncFieldChange[]
): Promise<void> {
  const maxUtmBefore = maxUtmMonthParts();
  if (!isSbifUtmStale(cl, { forceSbif: FORCE_SBIF, maxUtm: maxUtmBefore })) {
    console.log("sync: BCentral UTM — skip (forward publication already in DB).");
    return;
  }
  const fetchEnd = sbifMonthlyPublicationEndYmd(cl);
  const lastParts = maxUtmMonthParts();
  const start = portfolioStartYmd();
  const anchor = lastParts ?? monthBeforeCalendar(parseYmdParts(start).y, parseYmdParts(start).m);
  let rows: { date: string; utmClp: number }[] = [];
  try {
    rows = await fetchUtmAfterMonth(anchor.y, anchor.m, creds, fetchEnd);
  } catch (e) {
    if (isBcentralNoDataError(e)) {
      console.warn(
        `sync: BCentral UTM — no rows after ${anchor.y}-${String(anchor.m).padStart(2, "0")} through ${fetchEnd}.`
      );
    } else throw e;
  }
  const n = upsertUtmRows(rows, syncDryRun);
  const newest = rows.length > 0 ? rows[rows.length - 1] : undefined;
  // BCentral returns the anchor month's observation again on every fetch (the
  // monthly obs intersects any window inside that month), so `n > 0` alone would
  // log a phantom change each run — only report when a genuinely newer month landed.
  const newestParts = newest ? parseYmdParts(newest.date.slice(0, 10)) : null;
  if (
    n > 0 &&
    newest &&
    newestParts &&
    (!maxUtmBefore || compareYearMonth({ y: newestParts.y, m: newestParts.m }, maxUtmBefore) > 0)
  ) {
    changes.push({
      group: "sbif_utm",
      label: "BCentral UTM",
      oldValue: "—",
      newValue: formatSyncClp(Math.round(newest.utmClp)),
      oldDate: null,
      newDate: newest.date.slice(0, 10),
    });
  }
  if (!syncDryRun && isSbifUtmCoverageComplete(maxUtmMonthParts(), cl)) {
    state.sbifUtmMonth = cl.monthKey;
  }
  console.log(
    `sync: BCentral UTM — ${n} row(s) after ${anchor.y}-${String(anchor.m).padStart(2, "0")} through ${fetchEnd} (${syncDryRun ? "dry-run" : "ok"})`
  );
}

async function runSbifIpc(
  cl: ReturnType<typeof chileWallClockNow>,
  creds: BcentralCredentials,
  state: GlobalSyncStateFile,
  changes: SyncFieldChange[]
): Promise<void> {
  if (!isSbifMonthlyStale(cl, state.sbifIpcMonth, { forceSbif: FORCE_SBIF })) {
    console.log("sync: BCentral IPC — skip (monthly window or already synced this month).");
    return;
  }
  const lastParts = maxIpcMonthParts();
  const start = portfolioStartYmd();
  const sp = parseYmdParts(start);
  const anchor = lastParts ?? monthBeforeCalendar(sp.y, sp.m);
  const anchorYmd = `${anchor.y}-${String(anchor.m).padStart(2, "0")}-01`;
  // The anchor month is fetched again: the writer checks it against the stored row, so a revised
  // or rebased series throws instead of being spliced onto the old one.
  const rows = await fetchIpcMonthsVerified(creds, anchorYmd, cl.ymd);
  const n = writeVerifiedIpcRows(rows, { replace: false, dryRun: syncDryRun });
  if (n > 0) {
    const newest = rows[rows.length - 1];
    changes.push({
      group: "sbif_ipc",
      label: "BCentral IPC",
      oldValue: "—",
      newValue: newest ? formatSyncIndex(newest.ipcIndex) : `+${n}`,
      oldDate: null,
      newDate: newest?.date?.slice(0, 10) ?? null,
    });
  }
  // The INE's official variation, as the SII publishes it (the figure tax reajustes use): this
  // year's table, plus last year's while its December is missing.
  const officialYears = db
    .prepare(`SELECT 1 FROM ipc_official_monthly WHERE month = ?`)
    .get(`${cl.year - 1}-12-01`)
    ? [cl.year]
    : [cl.year - 1, cl.year];
  const official = [];
  for (const y of officialYears) official.push(...(await fetchSiiOfficialIpcYear(y)));
  const officialResult = writeOfficialIpcMonths(official, syncDryRun);
  if (officialResult.added > 0) {
    const newest = official[official.length - 1]!;
    changes.push({
      group: "sbif_ipc",
      label: "SII IPC oficial",
      oldValue: "—",
      newValue: `${newest.variationPct}%`,
      oldDate: null,
      newDate: newest.month,
    });
  }
  if (!syncDryRun) state.sbifIpcMonth = cl.monthKey;
  console.log(`sync: BCentral IPC — ${n} row(s) after ${anchor.y}-${String(anchor.m).padStart(2, "0")} (${syncDryRun ? "dry-run" : "ok"})`);
}

/**
 * The food IPC (division 01, `ipc_division_monthly`): from the newest stored month (fetched again,
 * so a revised or rebased series throws instead of being spliced on), else from the series' first
 * month, through today.
 */
async function runSbifIpcFood(
  cl: ReturnType<typeof chileWallClockNow>,
  creds: BcentralCredentials,
  state: GlobalSyncStateFile,
  changes: SyncFieldChange[]
): Promise<void> {
  if (!isSbifMonthlyStale(cl, state.sbifIpcFoodMonth, { forceSbif: FORCE_SBIF })) {
    console.log("sync: BCentral food IPC — skip (monthly window or already synced this month).");
    return;
  }
  const anchorYmd = maxIpcDivisionMonth(IPC_FOOD_DIVISION) ?? BCENTRAL_IPC_FOOD_FIRST_MONTH;
  const rows = await fetchIpcFoodMonthsVerified(creds, anchorYmd, cl.ymd);
  const n = writeVerifiedIpcDivisionRows(IPC_FOOD_DIVISION, rows, { dryRun: syncDryRun });
  if (n > 0) {
    const newest = rows[rows.length - 1];
    changes.push({
      group: "sbif_ipc_food",
      label: "BCentral IPC alimentos",
      oldValue: "—",
      newValue: newest ? formatSyncIndex(newest.ipcIndex) : `+${n}`,
      oldDate: null,
      newDate: newest?.date?.slice(0, 10) ?? null,
    });
  }
  if (!syncDryRun) state.sbifIpcFoodMonth = cl.monthKey;
  console.log(`sync: BCentral food IPC — ${n} new row(s) from ${anchorYmd} (${syncDryRun ? "dry-run" : "ok"})`);
}

async function runFintualRnComposition(
  cl: ReturnType<typeof chileWallClockNow>,
  state: GlobalSyncStateFile,
  changes: SyncFieldChange[],
  notes: SyncStepNote[],
  errors: SyncStepError[]
): Promise<void> {
  const step = "Risky Norris composition";
  if (syncDryRun) {
    console.log("sync: Risky Norris composition — dry-run skip");
    return;
  }
  const result = await syncRiskyNorrisComposition(cl, state);

  if ("error" in result.official_refresh) {
    errors.push({
      step,
      message: `official serie price refresh failed (anchored on the stored series): ${result.official_refresh.error}`,
    });
  } else if (result.official_refresh.results.some((r) => r.rows.length > 0)) {
    changes.push(...fintualOfficialSerieSyncChanges(result.official_refresh.results));
    errors.push(...fintualOfficialSerieCorrectionErrors(result.official_refresh.results));
  }

  const apv =
    result.anchor_apv_fund_unit_clp != null ? ` (APV ${formatSyncIndex(result.anchor_apv_fund_unit_clp)})` : "";
  notes.push({
    step,
    message:
      `${result.holdings_count} ETFs as of ${result.positions_date} (ETF sleeve ${(result.raw_etf_weight_sum * 100).toFixed(1)}% normalized); ` +
      `anchored ${result.composition_date} at cuota ${formatSyncIndex(result.anchor_fund_unit_clp)}${apv}`,
  });

  const check = result.self_check;
  if (check != null) {
    const sign = check.error_bp >= 0 ? "+" : "";
    const line =
      `proxy self-check: the ${check.previous_anchor_ymd} anchor predicted ${formatSyncIndex(check.predicted_clp)} for ${check.anchor_ymd}, ` +
      `official ${formatSyncIndex(check.official_clp)} (${sign}${check.error_bp.toFixed(1)} bp)`;
    notes.push({ step, message: line });
    if (check.alarm) {
      errors.push({
        step,
        message: `${line} — beyond ${RN_COMPOSITION_SELF_CHECK_ERROR_BP} bp: check the anchor pairing (composition_date vs the cuota's session) and the composition`,
      });
    }
  } else if (result.self_check_error) {
    errors.push({ step, message: `proxy self-check unavailable: ${result.self_check_error}` });
  }

  if (result.history.status === "conflict") {
    const diffs = result.history.differences
      .map((d) => `${d.ticker} ${d.stored == null ? "—" : (d.stored * 100).toFixed(2) + "%"} → ${d.stated == null ? "—" : (d.stated * 100).toFixed(2) + "%"}`)
      .join(", ");
    errors.push({
      step,
      message: `Fintual restated the ${result.positions_date} basket (${diffs}); the history keeps the first statement, the proxy prices on the new one`,
    });
  }
  const { entered, left, previous_positions_date, previous_holdings_count } = result.ticker_changes;
  if (result.history.status === "inserted" && previous_positions_date != null && (entered.length || left.length)) {
    const parts = [
      ...(entered.length ? [`+${entered.join(", +")}`] : []),
      ...(left.length ? [`−${left.join(", −")}`] : []),
    ];
    notes.push({
      step,
      message: `basket changed vs ${previous_positions_date}: ${parts.join(" ")}`,
    });
  }

  // A slot that re-read the same basket wrote nothing: no change, so no market notice drops the
  // caches (the notice fires when the run's changes are not empty).
  if (result.basket_written) {
    changes.push({
      group: "fintual",
      label: "Risky Norris proxy composition",
      oldValue: previous_holdings_count == null ? "—" : `${previous_holdings_count} holdings`,
      newValue: `${result.holdings_count} holdings`,
      oldDate: previous_positions_date,
      newDate: result.positions_date,
    });
  }
  console.log(
    `sync: Risky Norris composition — ${result.holdings_count} ETF(s) as of ${result.positions_date}, anchored ${result.composition_date} (${result.tickers.join(", ")})`
  );
}

async function runCmfRnPortfolio(
  cl: ReturnType<typeof chileWallClockNow>,
  state: GlobalSyncStateFile,
  changes: SyncFieldChange[],
  notes: SyncStepNote[],
  errors: SyncStepError[]
): Promise<void> {
  const step = "CMF Risky Norris filing";
  if (syncDryRun) {
    console.log("sync: CMF Risky Norris filing — dry-run skip");
    return;
  }
  const result = await syncCmfRnPortfolio(cl, state);
  for (const p of result.processed) {
    const label = `${p.period.slice(0, 4)}-${p.period.slice(4, 6)}`;
    const recorded =
      p.record === "inserted" ? "recorded" : p.record === "fintual_dated" ? "Fintual stated that day, kept" : "already on record";
    const cc = p.cross_check;
    let compare: string;
    if (cc.fintual_positions_date == null) {
      compare = `no Fintual basket within ${CMF_RN_CROSS_CHECK_MAX_GAP_DAYS} days to compare`;
    } else {
      const parts: string[] = [];
      if (cc.entered.length) parts.push(`CMF lists +${cc.entered.join(", +")}`);
      if (cc.left.length) parts.push(`Fintual listed −${cc.left.join(", −")}`);
      parts.push(`max weight gap ${((cc.max_weight_gap ?? 0) * 100).toFixed(1)} pt`);
      compare = `vs Fintual ${cc.fintual_positions_date}: ${parts.join("; ")}`;
    }
    const line =
      `filing ${label}: ${p.holdings.length} ETFs (sleeve ${(p.etf_weight_sum * 100).toFixed(1)}% of assets), ${recorded}; ${compare}`;
    notes.push({ step, message: line });
    if (cc.alarm) {
      errors.push({
        step,
        message: `${line} — the regulator's month-end basket disagrees with Fintual's statement: check the positions feed`,
      });
    }
    if (p.record === "inserted") {
      changes.push({
        group: "fintual",
        label: "Risky Norris basket (CMF filing)",
        oldValue: "—",
        newValue: `${p.holdings.length} holdings`,
        oldDate: null,
        newDate: p.month_end,
      });
    }
    console.log(`sync: CMF Risky Norris filing — ${line}`);
  }
  if (result.not_published) {
    const label = `${result.not_published.slice(0, 4)}-${result.not_published.slice(4, 6)}`;
    notes.push({ step, message: `filing ${label} not published yet (asked once today)` });
    console.log(`sync: CMF Risky Norris filing — ${label} not published yet`);
  }
}

/**
 * Run all external syncs. Returns exit code 0 on success, 1 if any step failed. `sources` (tests)
 * names the steps to run in place of the stale rule's list.
 */
export async function runGlobalSyncAll(opts?: {
  dryRun?: boolean;
  sources?: readonly GlobalSyncSource[];
}): Promise<number> {
  syncDryRun = opts?.dryRun ?? process.argv.includes("--dry-run");
  const syncChanges: SyncFieldChange[] = [];
  const stepErrors: SyncStepError[] = [];
  const stepNotes: SyncStepNote[] = [];
  const logOpts: SyncRunLogOptions = {};
  let stale: GlobalSyncSource[] = [];
  /** Sources stale when the run started (log must not re-check after updates). */
  let staleAtStart: GlobalSyncSource[] = [];
  let state: GlobalSyncStateFile | null = null;
  let fintualStateAtStart: string | null = null;
  /** The official serie check the goals poll ran this run, and how it went. */
  let officialSerieCheck: { ok: true } | { ok: false; error: unknown } | null = null;
  /** The run threw outside every step: a failed attempt of the run itself (`sync:all`). */
  let fatal: string | null = null;
  let cl = chileWallClockNow();

  try {
    loadRootDotenv();
    cl = chileWallClockNow();
    state = loadGlobalSyncState();
    fintualStateAtStart = fintualValuationStateFingerprint(state);
    stale = opts?.sources ? [...opts.sources] : staleSyncSources(cl, state, { force: FORCE, forceSbif: FORCE_SBIF });
    staleAtStart = [...stale];
    console.log(
      `sync:all — Chile ${cl.ymd} ${String(cl.hour).padStart(2, "0")}:${String(cl.minute).padStart(2, "0")} (${syncDryRun ? "dry-run" : "live"})` +
        (stale.length ? ` stale=[${stale.join(", ")}]` : " nothing stale")
    );

    // The sources that carry prices only fetch here and are written together below: each write drops
    // the caches, and a visitor's page would be built again after every one of them.
    const prices: PreparedSyncStep[] = [];
    await prepareSyncStepIfStale("afp_uno", stale, stepErrors, state!, cl, prices, () =>
      fetchAfpUno(cl, state!, syncChanges, stepNotes)
    );

    await prepareSyncStepIfStale("afc_cic", stale, stepErrors, state!, cl, prices, () =>
      fetchAfcCic(cl, state!, syncChanges, stepNotes)
    );

    await runSyncStepIfStale("fintual", stale, stepErrors, state!, cl, async () => {
      const fintualResult = await runFintual(cl, state!, syncChanges, stepNotes);
      if (fintualResult.fintualNoChange) logOpts.fintualNoChange = true;
      if (fintualResult.polled) {
        try {
          await runFintualOfficialSeriesCheck(cl, state!, syncChanges, stepErrors);
          officialSerieCheck = { ok: true };
        } catch (e) {
          officialSerieCheck = { ok: false, error: e };
        }
        // An attempt of its own source; when that source's step runs below, the step records it.
        if (!stale.includes("fintual_official_serie")) recordSyncSourceAttempt("fintual_official_serie", stepErrors, officialSerieCheck);
      }
      if (fintualResult.readError !== undefined) throw fintualResult.readError;
    });

    await runSyncStepIfStale("fintual_official_serie", stale, stepErrors, state!, cl, async () => {
      if (officialSerieCheck) {
        console.log("sync: Fintual official serie — already checked by the goals poll this run.");
        if (!officialSerieCheck.ok) throw officialSerieCheck.error;
        return;
      }
      await runFintualOfficialSeriesCheck(cl, state!, syncChanges, stepErrors);
    });

    await runSyncStepIfStale("fintual_rn_composition", stale, stepErrors,
      state!,
      cl,
      async () => {
        await runFintualRnComposition(cl, state!, syncChanges, stepNotes, stepErrors);
      }
    );

    await runSyncStepIfStale("cmf_rn_portfolio", stale, stepErrors, state!, cl, async () => {
      await runCmfRnPortfolio(cl, state!, syncChanges, stepNotes, stepErrors);
    });

    await prepareSyncStepIfStale("yahoo_fx_usd", stale, stepErrors, state!, cl, prices, () =>
      fetchYahooFxUsd(state!, syncChanges, stepNotes)
    );
    await prepareSyncStepIfStale("fx_pairs", stale, stepErrors, state!, cl, prices, () =>
      fetchFxPairs(stepNotes)
    );
    await prepareSyncStepIfStale("stocks_nyse", stale, stepErrors, state!, cl, prices, () =>
      fetchStocksNyse(state!, syncChanges, stepNotes)
    );
    for (const { source, market, label } of MARKET_EOD_SOURCES) {
      await prepareSyncStepIfStale(source, stale, stepErrors, state!, cl, prices, () =>
      fetchStocksMarket(source, market, label, syncChanges, stepNotes)
    );
    }
    await prepareSyncStepIfStale("crypto_eod", stale, stepErrors, state!, cl, prices, () =>
      fetchCryptoEod(cl, state!, syncChanges)
    );

    await writePreparedSyncSteps(prices, stepErrors, { state, changes: syncChanges, notes: stepNotes }, cl, { dryRun: syncDryRun });

    // Its own step: a payment that cannot be read must not hold back the prices.
    if (!syncDryRun) {
      await runSyncStep("USD/CLP buy and sell of the payment days", stepErrors, async () => {
        const stored = storeInferredBidAskOfPaymentDays();
        if (stored > 0) console.log(`sync: USD/CLP buy and sell — ${stored} payment day(s) inferred from the mid`);
      });
    }

    const bcentral = loadBcentralCredentials();
    if (!bcentral) {
      console.warn("sync: BCentral — skip (no account: npm run setup, or BCENTRAL_EMAIL and BCENTRAL_PASSWORD in .env).");
      // Without them the Banco Central sources are «not configured», so never stale: only this says so.
      raiseConditionOnce(
        BCENTRAL_CREDENTIALS_CONDITION_KEY,
        BCENTRAL_CREDENTIALS_TITLE,
        "No Banco Central account is set (npm run setup, or BCENTRAL_EMAIL and BCENTRAL_PASSWORD in the server's .env), so the global sync reads nothing " +
          "from Banco Central: no euro observado and no IPC index. The UF, the UTM, the official IPC variation and the " +
          "dólar observado are read from the SII's tables instead; its dollar table can trail by days and leaves " +
          "31 December blank.\n" +
          "This notification stays open until a sync run finds them (the server reads them live).",
        { dryRun: syncDryRun, jobId: null }
      );
      // One source per series: the SII's tables only while Banco Central is not configured.
      await runSyncStepIfStale("sii_uf", stale, stepErrors, state!, cl, async () => {
        await runSiiUf(cl, state!, syncChanges);
      });
      await runSyncStepIfStale("sii_utm", stale, stepErrors, state!, cl, async () => {
        await runSiiUtm(cl, syncChanges);
      });
      // After `sii_uf`: every month is checked against the UF.
      await runSyncStepIfStale("sii_ipc", stale, stepErrors, state!, cl, async () => {
        await runSiiIpc(cl, syncChanges);
      });
      await runSyncStepIfStale("sii_observado", stale, stepErrors, state!, cl, async () => {
        await runSiiObservado(cl, state!, syncChanges);
      });
    } else {
      resolveAppMessages(BCENTRAL_CREDENTIALS_CONDITION_KEY, syncDryRun);
      await runSyncStepIfStale("sbif_usd", stale, stepErrors, state!, cl, async () => {
        await runSbifUsd(cl, state!, bcentral, syncChanges, stepErrors, stepNotes);
      });
      await runSyncStepIfStale("sbif_eur", stale, stepErrors, state!, cl, async () => {
        await runSbifEur(cl, state!, bcentral, syncChanges, stepErrors, stepNotes);
      });
      if (cl.day < 9 && !FORCE_SBIF) {
        console.log(
          "sync: BCentral — skip UF/UTM/IPC (before day 9; series often incomplete earlier — use --force-sbif to override)."
        );
      } else {
        await runSyncStepIfStale("sbif_uf", stale, stepErrors, state!, cl, async () => {
          await runSbifUf(cl, bcentral, state!, syncChanges);
        });
        await runSyncStepIfStale("sbif_utm", stale, stepErrors, state!, cl, async () => {
          await runSbifUtm(cl, bcentral, state!, syncChanges);
        });
        await runSyncStepIfStale("sbif_ipc", stale, stepErrors, state!, cl, async () => {
          await runSbifIpc(cl, bcentral, state!, syncChanges);
        });
        await runSyncStepIfStale("sbif_ipc_food", stale, stepErrors, state!, cl, async () => {
          await runSbifIpcFood(cl, bcentral, state!, syncChanges);
        });
      }
    }
  } catch (e) {
    fatal = syncErrorMessage(e);
    console.error(`sync:all — fatal: ${fatal}`);
    stepErrors.push({ step: "sync:all", message: fatal });
  }
  // Each part runs whatever an earlier one did: a run log that fails to write must not keep the
  // state or the source outcomes from being saved. A part that throws fails the run (rethrown
  // below), which the scheduler reports as `scheduler-run:sync:scheduler`.
  const partErrors: string[] = [];
  const part = (name: string, fn: () => void) => {
    try {
      fn();
    } catch (e) {
      console.error(`sync:all — ${name} failed: ${e instanceof Error ? (e.stack ?? e.message) : e}`);
      partErrors.push(`${name}: ${syncErrorMessage(e)}`);
    }
  };
  // The rows the sync wrote are in the change log; the notice drops the market families in the
  // same step (and covers what no table holds).
  part("cache drop", () => {
    if (!syncDryRun && syncChanges.length > 0) invalidateMarketDataAggregations();
  });
  part("run log", () =>
    insertSyncRunLog(staleAtStart, syncChanges, syncDryRun, {
      ...logOpts,
      notes: stepNotes,
      errors: stepErrors,
    })
  );
  part("state save", () => {
    if (!syncDryRun && state) saveGlobalSyncState(state);
  });
  // A Fintual poll can move what the APV / Reserva values read (settled, applied, goals NAV)
  // without writing a row: the bar landed earlier, or the NAV matched the DB. Dropped after the
  // save, so the rebuild reads the new state.
  part("Fintual cache drop", () => {
    if (
      !syncDryRun &&
      state &&
      syncChanges.length === 0 &&
      fintualStateAtStart != null &&
      fintualValuationStateFingerprint(state) !== fintualStateAtStart
    ) {
      invalidateMarketDataAggregations();
    }
  });
  part("source outcomes", () => {
    const runOutcome: SyncSourceOutcome =
      fatal == null
        ? { source: SYNC_ALL_SOURCE, label: SYNC_ALL_LABEL, at: new Date(), ok: true }
        : { source: SYNC_ALL_SOURCE, label: SYNC_ALL_LABEL, at: new Date(), ok: false, message: fatal };
    recordSyncSourceOutcomes([...takeSyncStepOutcomes(stepErrors), runOutcome], { dryRun: syncDryRun });
  });
  if (partErrors.length > 0) throw new Error(`sync:all — the run's wrap-up failed: ${partErrors.join("; ")}`);
  if (stepErrors.length > 0) {
    console.log(`sync:all — done with ${stepErrors.length} error(s).`);
    return 1;
  }
  console.log("sync:all — done.");
  return 0;
}

/** Missing Banco Central credentials (`bcentralCredentials.ts`); a run that finds them resolves it. */
export const BCENTRAL_CREDENTIALS_CONDITION_KEY = "config:bcentral-credentials";
export const BCENTRAL_CREDENTIALS_TITLE = "Banco Central credentials missing";

