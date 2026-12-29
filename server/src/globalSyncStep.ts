/**
 * Per-source step runner for the global sync orchestrator (`runGlobalSyncAll`).
 * The failure contract lives here: a throwing step records a `SyncStepError` and
 * returns — it never aborts the run, so one broken source (Yahoo down, BCentral
 * credential expiry) cannot block the others. A source's user-forced-stale flag is
 * cleared only after a successful step, unless the source is still naturally stale
 * (e.g. NYSE close not yet published).
 *
 * Each attempted source's outcome is kept with the run (keyed by the run's error list, so two runs
 * or two tests never mix) and handed to `recordSyncSourceOutcomes` when the run ends
 * (`syncSourceFailures.ts`: the failing-source notifications).
 *
 * The price sources run in two halves: `prepareSyncStepIfStale` fetches, and `writePreparedSyncSteps`
 * writes what every one of them fetched in one transaction, so a run drops the caches once.
 */
import { deploymentProfile } from "./config.js";
import type { ChileWallClock } from "./chileDate.js";
import { db, dbInTransaction } from "./db.js";
import { clearUserForcedStale, keepUserForcedStaleAfterSuccess, SYNC_SOURCES, type GlobalSyncSource } from "./globalSyncStale.js";
import type { GlobalSyncStateFile } from "./globalSyncState.js";
import type { SyncFieldChange, SyncStepError, SyncStepNote } from "./syncRunLog.js";
import type { SyncSourceOutcome } from "./syncSourceFailures.js";
import { forgetRolledBackSavepoint } from "./savepointRollback.js";
import { beginWork } from "./stallWork.js";

const outcomesByRun = new WeakMap<SyncStepError[], SyncSourceOutcome[]>();

/** The outcomes of the sources attempted in the run whose error list is `errors`, removed from the run. */
export function takeSyncStepOutcomes(errors: SyncStepError[]): SyncSourceOutcome[] {
  const outcomes = outcomesByRun.get(errors) ?? [];
  outcomesByRun.delete(errors);
  return outcomes;
}

export function syncErrorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export async function runSyncStep(
  step: string,
  errors: SyncStepError[],
  fn: () => Promise<void>
): Promise<void> {
  try {
    await fn();
  } catch (e) {
    const message = syncErrorMessage(e);
    console.error(`sync: ${step} — error: ${message}`);
    errors.push({ step, message });
  }
}

/**
 * An attempt of `source` made inside another source's step (the official serie check beside the ask for the goals):
 * a failure is a line of the run's errors under the source's label, and either way the attempt is
 * one of the source's outcomes, as if its own step had run.
 */
export function recordSyncSourceAttempt(
  source: GlobalSyncSource,
  errors: SyncStepError[],
  attempt: { ok: true } | { ok: false; error: unknown }
): void {
  const step = SYNC_SOURCES[source].label;
  const outcomes = outcomesByRun.get(errors) ?? [];
  outcomesByRun.set(errors, outcomes);
  if (attempt.ok) {
    outcomes.push({ source, label: step, at: new Date(), ok: true });
    return;
  }
  const message = syncErrorMessage(attempt.error);
  console.error(`sync: ${step} — error: ${message}`);
  errors.push({ step, message });
  outcomes.push({ source, label: step, at: new Date(), ok: false, message });
}

/** Run `source`'s step when it is in the run's stale list; its label is the source table's (`SYNC_SOURCES`). */
export async function runSyncStepIfStale(
  source: GlobalSyncSource,
  stale: readonly GlobalSyncSource[],
  errors: SyncStepError[],
  state: GlobalSyncStateFile,
  cl: ChileWallClock,
  fn: () => Promise<void>
): Promise<void> {
  const step = SYNC_SOURCES[source].label;
  if (!stale.includes(source)) {
    // A source this deployment never runs (the demo's author-only ones) is not a step at all.
    if (!deploymentProfile().disabledSyncSources.has(source)) console.log(`sync: ${step} — skip (not stale).`);
    return;
  }
  const errorsBefore = errors.length;
  let thrown: unknown = undefined;
  let failed = false;
  // Named by the event-loop stall log while it runs (its fetches and its writes in one span).
  const endWork = beginWork(`sync ${step}`);
  await runSyncStep(step, errors, async () => {
    try {
      await fn();
    } catch (e) {
      failed = true;
      thrown = e;
      throw e;
    }
  });
  endWork();
  const outcomes = outcomesByRun.get(errors) ?? [];
  outcomesByRun.set(errors, outcomes);
  outcomes.push(
    failed
      ? { source, label: step, at: new Date(), ok: false, message: syncErrorMessage(thrown) }
      : { source, label: step, at: new Date(), ok: true }
  );
  if (errors.length === errorsBefore && !keepUserForcedStaleAfterSuccess(source, cl, state)) {
    clearUserForcedStale(state, source);
  }
}

/**
 * The write half of a source: what it fetched, its log lines and its state fields, synchronously. A
 * throw takes back all of it; a returned error keeps it and still fails the source (a currency pair
 * that failed beside others that did not).
 */
export type SyncStepWrite = () => Error | void;

export type PreparedSyncStep = { source: GlobalSyncSource; write: SyncStepWrite };

/** What the steps of one run record into, taken back with a write that is rolled back. */
export type SyncStepRecords = {
  state: GlobalSyncStateFile;
  changes: SyncFieldChange[];
  notes: SyncStepNote[];
};

/**
 * The fetch half of `source`'s step when it is stale: its write joins `prepared`, or a failed fetch
 * is the source's failure now. A step that finds nothing to do returns null and succeeds.
 */
export async function prepareSyncStepIfStale(
  source: GlobalSyncSource,
  stale: readonly GlobalSyncSource[],
  errors: SyncStepError[],
  state: GlobalSyncStateFile,
  cl: ChileWallClock,
  prepared: PreparedSyncStep[],
  fetch: () => Promise<SyncStepWrite | null>
): Promise<void> {
  let write: SyncStepWrite | null = null;
  try {
    if (stale.includes(source)) {
      const endWork = beginWork(`sync ${SYNC_SOURCES[source].label}`);
      try {
        write = await fetch();
      } finally {
        endWork();
      }
    }
  } catch (e) {
    return runSyncStepIfStale(source, stale, errors, state, cl, () => Promise.reject(e));
  }
  if (write) prepared.push({ source, write });
  else await runSyncStepIfStale(source, stale, errors, state, cl, async () => {});
}

/**
 * Writes every prepared step in one transaction, each in a savepoint of its own: a step that throws
 * is rolled back and fails alone. A source's outcome is recorded only after the commit; a commit that
 * fails is the failure of every one of them. A dry run writes nothing and opens no transaction.
 */
export async function writePreparedSyncSteps(
  prepared: readonly PreparedSyncStep[],
  errors: SyncStepError[],
  records: SyncStepRecords,
  cl: ChileWallClock,
  opts: { dryRun: boolean }
): Promise<void> {
  if (prepared.length === 0) return;
  const failures = new Map<GlobalSyncSource, unknown>();
  const writeAll = () => {
    for (const { source, write } of prepared) {
      const restore = snapshotRecords(records);
      try {
        const kept = opts.dryRun ? write() : db.transaction(write)();
        if (kept) failures.set(source, kept);
      } catch (e) {
        // Some errors (a full disk) end the whole transaction: nothing after them may write.
        if (!opts.dryRun && !dbInTransaction()) throw e;
        restore();
        if (!opts.dryRun) forgetRolledBackSavepoint();
        failures.set(source, e);
      }
    }
  };
  const restoreAll = snapshotRecords(records);
  const endWork = beginWork("sync price writes");
  try {
    if (opts.dryRun) writeAll();
    else db.transaction(writeAll)();
  } catch (e) {
    restoreAll();
    for (const { source } of prepared) failures.set(source, e);
  } finally {
    endWork();
  }
  const sources = prepared.map((p) => p.source);
  for (const source of sources) {
    await runSyncStepIfStale(source, sources, errors, records.state, cl, async () => {
      if (failures.has(source)) throw failures.get(source);
    });
  }
}

/** The records as they are now; the returned function puts them back in place. */
function snapshotRecords({ state, changes, notes }: SyncStepRecords): () => void {
  const stateBefore = structuredClone(state);
  const changesBefore = changes.length;
  const notesBefore = notes.length;
  return () => {
    for (const key of Object.keys(state)) delete (state as Record<string, unknown>)[key];
    Object.assign(state, stateBefore);
    changes.length = changesBefore;
    notes.length = notesBefore;
  };
}
