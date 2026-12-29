/**
 * What a read of Fintual's goals (`broker.goals`, sent by ingest) changes here: each tracked goal's value
 * and its fund's valor cuota of the publish day, the day's sync state, the checks of Fintual's figures
 * against the ledger, and the goals nobody tracks, which are declared once their price proves their serie.
 *
 * The server reads nothing of the person's from Fintual: ingest does, asked for on the goals' own evening
 * schedule (`fintualGoalsReadRequest.ts`) and once more in the nightly run. The read is judged on the
 * clock it was made at, so one kept in a file (`--stored`) says what it said then. What the server still
 * asks Fintual is public and names nobody: the funds' official prices and Fintual's list of series
 * (`fintualPublicSeriePrice.ts`, `fintualGoalDiscovery.ts`) and the Risky Norris basket.
 */
import type { BrokerGoalsApplyDetails, BrokerGoalsPayload } from "nw-tracker-contracts";
import { insertAppMessage } from "./appMessages.js";
import { invalidateMarketDataAggregations } from "./cacheRegistry.js";
import { chileWallClockAt, type ChileWallClock } from "./chileDate.js";
import { db } from "./db.js";
import { loadGoalIdOverrides, matchGoalToImportNotes, writeGoalsSnapshot, type FintualGoalRow } from "./fintualGoalsSnapshot.js";
import {
  applyFintualGoalsSnapshotToDb,
  cleanupUnreconciledFintualCertFundUnitsForPoll,
  collectFintualGoalValuationChanges,
  fintualEveningCatchUpComplete,
  fintualMappedGoalsApiSignature,
  fintualNavUnchangedSinceLastApply,
  fintualSnapshotMatchesDb,
  markFintualAppliedFromPoll,
  markFintualEveningSettledWhenCurrent,
  pickFintualApplySnapshot,
  resolveFintualGoalApplyAccount,
  syncFintualFundUnitsFromResolutions,
} from "./fintualApplyShared.js";
import { fintualCertGoalImportKeyById } from "./fintualCertV2.js";
import { fintualCertV2AnyHeldFundMissingDayRow, fintualCertV2PollReconciled } from "./fintualCertV2Reconcile.js";
import { recordFintualGoalChecks } from "./fintualGoalChecks.js";
import { discoverFintualGoals, lookUpFintualSeries, restateFintualGoalsFromRead, type FintualSerieLookups, type UntrackedFintualGoal } from "./fintualGoalDiscovery.js";
import { writeFintualGoalNavs } from "./fintualGoalNavs.js";
import { fintualGoalsPollAt, type DueFintualGoalsPoll } from "./fintualGoalsPoll.js";
import { learnFintualGoalName } from "./fintualNamedGoals.js";
import { fintualPollDayStillUnresolved } from "./fintualPublishDate.js";
import {
  describeFintualGoalResolution,
  resolveFintualGoalNavs,
  type FintualGoalAccruedBalance,
  type FintualGoalRowWithMatch,
  type ResolveFintualGoalNavsResult,
} from "./fintualRealAssetNav.js";
import { resolveFintualLoginCondition } from "./fintualSignInCondition.js";
import { clearUserForcedStale, keepUserForcedStaleAfterSuccess, SYNC_SOURCES } from "./globalSyncStale.js";
import { fintualValuationStateFingerprint, loadGlobalSyncState, saveGlobalSyncState, type GlobalSyncStateFile } from "./globalSyncState.js";
import { IngestRefusal } from "./ingestReceiver.js";
import { formatSyncLogBody, type SyncFieldChange } from "./syncRunLog.js";
import { recordSyncSourceOutcomes } from "./syncSourceFailures.js";

type SentGoal = { row: FintualGoalRow; balance: FintualGoalAccruedBalance | { notRead: string } };

function sentGoal(g: BrokerGoalsPayload["goals"][number]): SentGoal {
  const row: FintualGoalRow = {
    id: g.goal_id,
    name: g.name,
    navClp: g.listed_value,
    ...(g.listed_by_itself ? {} : { navFromWeb: true }),
    goalType: g.goal_type,
    regime: g.regime,
  };
  const b = g.balance;
  if ("not_read" in b) return { row, balance: { notRead: b.not_read } };
  return {
    row,
    balance: {
      closureYmd: b.closure_ymd,
      accruedValuationClp: b.accrued_value,
      sharesValuationClp: b.shares_value,
      funds: b.funds.map((f) => ({ ticker: f.ticker, shares: f.shares, valuationClp: f.value })),
      pending: {
        fulfillmentDepositsClp: b.pending.deposits,
        fulfillmentWithdrawalsClp: b.pending.withdrawals_to_sell,
        paymentWithdrawalsClp: b.pending.withdrawals_to_pay,
      },
    },
  };
}

/** A goal is tracked by its id alone (`fintual_goals`): never priced onto an account by its name. */
const isTracked = (g: SentGoal): boolean => fintualCertGoalImportKeyById(g.row.id) != null;
const untrackedOf = (goals: readonly SentGoal[]): UntrackedFintualGoal[] => goals.filter((g) => !isTracked(g));

/** The public lookups that may declare a goal nobody tracks (network, before the transaction). */
export async function prepareFintualGoals(payload: BrokerGoalsPayload, fetchImpl?: typeof fetch): Promise<FintualSerieLookups> {
  const cl = chileWallClockAt(new Date(payload.read_at));
  if (!fintualGoalsPollAt(cl, loadGlobalSyncState()).due) return new Map();
  return lookUpFintualSeries(untrackedOf(payload.goals.map(sentGoal)), fetchImpl);
}

/** Every series' stored value on a day, as one comparable string. */
function fundUnitValuesOnDay(ymd: string): string {
  const rows = db
    .prepare(`SELECT series_key, unit_value FROM fund_unit_daily WHERE day = ? ORDER BY series_key`)
    .all(ymd) as { series_key: string; unit_value: number }[];
  return rows.map((r) => `${r.series_key}:${r.unit_value}`).join("|");
}

/** Each tracked goal's valuation out of the read. A goal whose balance was not read refuses the whole of it: no price by guess. */
function resolveTracked(tracked: readonly SentGoal[], overrides: Record<string, string>, pollCl: ChileWallClock): ResolveFintualGoalNavsResult & { rows: FintualGoalRowWithMatch[] } {
  const rows = tracked.map(({ row }) => ({ ...row, matchedNotes: matchGoalToImportNotes(row.id, row.name, overrides) }));
  const balances = new Map(tracked.map((g) => [g.row.id, g.balance]));
  try {
    return {
      rows,
      ...resolveFintualGoalNavs(rows, pollCl, (row) => {
        const balance = balances.get(row.id);
        if (!balance || "notRead" in balance) throw new Error(`Fintual goal ${row.id} (${row.name}): its balance was not read${balance ? ` (${balance.notRead})` : ""}`);
        return balance;
      }),
    };
  } catch (e) {
    throw new IngestRefusal("invalid_payload", e instanceof Error ? e.message : String(e));
  }
}

type Judged = {
  outcome: Extract<BrokerGoalsApplyDetails["outcome"], "written" | "unchanged" | "older_closure">;
  publishYmd: string;
  changes: SyncFieldChange[];
  /** The log says «No change» under Fintual. */
  noChange: boolean;
};

/** Judge the tracked goals of a read that is waited for; `state` is changed in place, `files` run once all of it stands. */
function judgeGoals(
  tracked: readonly SentGoal[],
  readAt: string,
  { cl, pollCl, carryPollYmd }: DueFintualGoalsPoll & { cl: ChileWallClock },
  state: GlobalSyncStateFile,
  files: (() => void)[],
  dryRun: boolean
): Judged {
  const overrides = loadGoalIdOverrides();
  const { rows: rowsWithMatch, resolutions, publishYmd } = resolveTracked(tracked, overrides, pollCl);
  for (const r of resolutions) {
    const line = describeFintualGoalResolution(r);
    if (line) console.log(`sync: Fintual — ${line}`);
  }
  // S6: the same figures judged per goal and Chile day; two days of one difference notify.
  if (!dryRun) {
    for (const v of recordFintualGoalChecks(resolutions, cl.ymd)) {
      if (v.status === "mismatch") {
        console.log(`sync: Fintual — ${v.goal_name}: ${v.check} differs by ${v.diff} (day ${v.streak}${v.notified ? ", notified" : ""})`);
      }
    }
  }
  // An older closure day than the one already applied (Fintual has published them out of order) is
  // a statement about that older day only: its cuotas are written under it, and neither the
  // goals snapshot nor the publish / applied markers follow Fintual backwards — they feed the
  // settled, stale and reconcile checks, which would then read a day that is behind the series.
  // The source stays stale, so the poll keeps asking for the day it is waiting on.
  const appliedPublishYmd = state.fintualLastAppliedPublishYmd;
  if (appliedPublishYmd != null && publishYmd < appliedPublishYmd) {
    const before = fundUnitValuesOnDay(publishYmd);
    syncFintualFundUnitsFromResolutions(resolutions, publishYmd, dryRun);
    const changed = fundUnitValuesOnDay(publishYmd) !== before;
    if (changed && !dryRun) invalidateMarketDataAggregations();
    console.log(
      `sync: Fintual — closure day ${publishYmd} is older than the applied ${appliedPublishYmd}; its cuotas ${changed ? "changed and were rewritten" : "are unchanged"}, sync state kept.`
    );
    return { outcome: "older_closure", publishYmd, changes: [], noChange: false };
  }

  const appliedRows = resolutions.map((r) => r.row);
  const picked = pickFintualApplySnapshot(appliedRows, overrides, pollCl, state, publishYmd);
  const snap = picked.snap;
  // The snapshot's `fetchedAt` feeds the publisher-lag rule: a dry run must not move it.
  if (!dryRun) files.push(() => writeGoalsSnapshot({ ...snap, fetchedAt: readAt }));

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
  if (!dryRun) {
    writeFintualGoalNavs(
      state.fintualLastCheckYmd,
      resolutions.map((r) => ({
        goalId: String(r.row.id),
        accountId: resolveFintualGoalApplyAccount(r.row).accountId,
        navClp: r.goalsApiNavClp,
      }))
    );
  }
  if (!stillUnresolved && carryPollYmd && !dryRun) {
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
  const judged = (changes: SyncFieldChange[]): Judged => ({
    outcome: changes.length > 0 ? "written" : "unchanged",
    publishYmd,
    changes,
    noChange: anyMapped && changes.length === 0,
  });
  const fintualLogChanges = collectFintualGoalValuationChanges(snap, resolutions);
  const unreconciledRemoved = cleanupUnreconciledFintualCertFundUnitsForPoll(
    snap.asOfDate,
    resolutions,
    dryRun
  );
  if (unreconciledRemoved > 0) {
    console.log(
      `sync: Fintual — removed ${unreconciledRemoved} unreconciled inferred fund_unit row(s) for ${snap.asOfDate}.`
    );
  }

  if (fintualNavUnchangedSinceLastApply(sig, state, publishYmd)) {
    let recordedLate = 0;
    // A late-publishing fund can land its cuota while the goals NAV endpoint still serves the
    // prior day's totals (both lag independently): the sig is unchanged but the publish-day bar
    // is missing. Write it now, or the poll loop would spin without ever recording the price.
    if (fintualCertV2AnyHeldFundMissingDayRow(snap.asOfDate)) {
      recordedLate = syncFintualFundUnitsFromResolutions(resolutions, snap.asOfDate, dryRun);
      if (recordedLate > 0) {
        if (!dryRun) invalidateMarketDataAggregations();
        console.log(
          `sync: Fintual — late publish: recorded ${recordedLate} fund unit value(s) for ${snap.asOfDate}.`
        );
      }
    }
    if (fintualSnapshotMatchesDb(snap, resolutions)) {
      markFintualEveningSettledWhenCurrent(state, pollCl, snap, dryRun, resolutions);
    }
    console.log(
      "sync: Fintual — API NAV unchanged since last apply; skip DB write (valuations already current)."
    );
    return { outcome: recordedLate > 0 ? "written" : "unchanged", publishYmd, changes: [], noChange: anyMapped };
  }

  syncFintualFundUnitsFromResolutions(resolutions, snap.asOfDate, dryRun);
  const unreconciledAfterSync = cleanupUnreconciledFintualCertFundUnitsForPoll(
    snap.asOfDate,
    resolutions,
    dryRun
  );
  if (unreconciledAfterSync > 0) {
    console.log(
      `sync: Fintual — removed ${unreconciledAfterSync} unreconciled inferred fund_unit row(s) after apply.`
    );
  }

  if (fintualSnapshotMatchesDb(snap, resolutions)) {
    markFintualAppliedFromPoll(state, cl, publishYmd, sig, dryRun);
    markFintualEveningSettledWhenCurrent(state, pollCl, snap, dryRun, resolutions);
    if (
      !dryRun &&
      fintualEveningCatchUpComplete(rowsWithMatch, overrides, pollCl, publishYmd) &&
      fintualCertV2PollReconciled(snap.asOfDate)
    ) {
      state.fintualEveningSettledYmd = pollCl.ymd;
    }
    console.log(
      `sync: Fintual — valuations already match API for publish ${publishYmd}; no DB update needed.`
    );
    return judged(fintualLogChanges);
  }

  const { applied, skipped, changes: fintualChanges } = applyFintualGoalsSnapshotToDb(
    snap,
    dryRun,
    { logChanges: fintualLogChanges }
  );
  if (!dryRun) {
    markFintualAppliedFromPoll(state, cl, publishYmd, sig, dryRun);
    markFintualEveningSettledWhenCurrent(state, pollCl, snap, dryRun, resolutions);
    if (
      fintualEveningCatchUpComplete(rowsWithMatch, overrides, pollCl, publishYmd) &&
      fintualCertV2PollReconciled(snap.asOfDate)
    ) {
      state.fintualEveningSettledYmd = pollCl.ymd;
    }
  }
  const pollNote = publishYmd !== pollCl.ymd ? ` (poll ${cl.ymd})` : "";
  console.log(
    `sync: Fintual — applied ${applied}, skipped ${skipped} for as_of=${snap.asOfDate}${pollNote} (${dryRun ? "dry-run" : "ok"})`
  );
  return judged(fintualChanges);
}

export function applyFintualGoals(payload: BrokerGoalsPayload, lookups: FintualSerieLookups, dryRun: boolean): BrokerGoalsApplyDetails {
  const goals = payload.goals.map(sentGoal);
  let tracked = goals.filter(isTracked);
  const cl = chileWallClockAt(new Date(payload.read_at));
  const state = loadGlobalSyncState();
  const stateAtStart = fintualValuationStateFingerprint(state);
  const nothing = (outcome: "not_due" | "older_reading"): BrokerGoalsApplyDetails => ({ goals: goals.length, tracked: tracked.length, outcome, publish_ymd: null, changes: 0, notes: [] });
  const last = state.fintualGoalsLastReadAt;
  if (last !== undefined && Date.parse(payload.read_at) < Date.parse(last)) return nothing("older_reading");
  const isNew = last === undefined || Date.parse(payload.read_at) > Date.parse(last);
  const poll = fintualGoalsPollAt(cl, state);

  const notes: string[] = [];
  const files: (() => void)[] = [];
  let judged: Judged | null = null;
  if (poll.due) {
    for (const g of payload.not_valued) notes.push(`goal ${g.goal_id} «${g.name}» is a ${g.kind}: a kind the app does not value`);
    const untracked = untrackedOf(goals);
    // Before their names are learned: the name the read states becomes the goal's own.
    if (!dryRun) notes.push(...restateFintualGoalsFromRead(goals.map((g) => g.row)));
    if (!dryRun) for (const { row } of goals) learnFintualGoalName(row.id, row.name, "goals_read");
    notes.push(...discoverFintualGoals(untracked, lookups, { dryRun }));
    // A goal just declared is valued with the read that declared it: its first day's price is stated only here.
    tracked = goals.filter(isTracked);
    judged = judgeGoals(tracked, payload.read_at, { ...poll, cl }, state, files, dryRun);
  } else {
    console.log(`sync: Fintual — goals read, nothing to do (${poll.why}).`);
  }
  const details = judged === null ? nothing("not_due") : { ...nothing("not_due"), outcome: judged.outcome, publish_ymd: judged.publishYmd, changes: judged.changes.length, notes };
  if (dryRun) return details;

  // The read itself worked, whatever it was for; one sent again from its file says nothing new of that.
  if (isNew) {
    const at = new Date();
    resolveFintualLoginCondition();
    recordSyncSourceOutcomes([{ source: "fintual", label: SYNC_SOURCES.fintual.label, at, ok: true }], { dryRun });
    if (!keepUserForcedStaleAfterSuccess("fintual", cl, state)) clearUserForcedStale(state, "fintual");
    state.fintualGoalsLastReadAt = payload.read_at;
  }
  if (judged !== null && (judged.changes.length > 0 || judged.noChange || notes.length > 0)) {
    const body = formatSyncLogBody(["fintual"], judged.changes, { fintualNoChange: judged.noChange, notes: notes.map((message) => ({ step: "Fintual", message })) });
    insertAppMessage("log", "Sync", body, { jobId: null });
  }
  // The state is a file: written last, when nothing above can still throw, and before the caches are
  // dropped, so that a rebuild reads it. A read can move what the APV and Reserva values read (settled,
  // applied) without writing a row: the bar landed earlier, or the NAV matched the database.
  for (const write of files) write();
  saveGlobalSyncState(state);
  if ((judged?.changes.length ?? 0) > 0 || fintualValuationStateFingerprint(state) !== stateAtStart) invalidateMarketDataAggregations();
  return details;
}
