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
 */
import { deploymentProfile } from "./config.js";
import type { ChileWallClock } from "./chileDate.js";
import { clearUserForcedStale, keepUserForcedStaleAfterSuccess, SYNC_SOURCES, type GlobalSyncSource } from "./globalSyncStale.js";
import type { GlobalSyncStateFile } from "./globalSyncState.js";
import type { SyncStepError } from "./syncRunLog.js";
import type { SyncSourceOutcome } from "./syncSourceFailures.js";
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
 * An attempt of `source` made inside another source's step (the goals poll's official serie check):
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
