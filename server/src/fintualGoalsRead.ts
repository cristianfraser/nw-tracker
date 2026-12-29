/**
 * How ingest's reads of Fintual's goals went, as the `fintual` source's own attempts: one that arrived is
 * recorded where it is applied (`fintualGoalsApply.ts`), one that failed here, from the run's report. The
 * step is found by its stored label, whichever run it was in.
 */
import { FINTUAL_GOALS_STEP_LABEL, type IngestRunStep } from "nw-tracker-contracts";
import { chileWallClockAt } from "./chileDate.js";
import { raiseFintualLoginCondition } from "./fintualSignInCondition.js";
import { loadGlobalSyncState } from "./globalSyncState.js";
import { isFintualSyncStale, SYNC_SOURCES } from "./globalSyncStale.js";
import { sourceStatedOn } from "./sourceSwitches.js";
import { recordSyncSourceOutcomes } from "./syncSourceFailures.js";

type ReportedStep = Pick<IngestRunStep, "label" | "ok" | "problems" | "failure_class">;

/**
 * `runFailure`: why a run of the goals' unit alone ended with no goals step (a lost run, an ingest too old
 * to know the unit); null for any other run.
 */
export function settleFintualGoalsRead(steps: readonly ReportedStep[], runFailure: string | null, now: Date): void {
  const step = steps.filter((s) => s.label === FINTUAL_GOALS_STEP_LABEL).at(-1);
  if (step ? step.ok : runFailure === null) return;
  if (!sourceStatedOn("fintual")) return;
  const message = step ? step.problems?.join("; ") || "the goals' read failed and said nothing" : `the goals were not read: ${runFailure}`;
  const failureClass = step?.failure_class;
  // `min_gap`: the session ended, and the tracker may not try another sign-in yet.
  if (failureClass?.class === "needs_owner" || failureClass?.kind === "min_gap") raiseFintualLoginCondition(message);
  // While nothing waits for the goals, a read that fails (the nightly's) is no attempt of the source.
  if (!isFintualSyncStale(chileWallClockAt(now), loadGlobalSyncState())) return;
  recordSyncSourceOutcomes([{ source: "fintual", label: SYNC_SOURCES.fintual.label, at: now, ok: false, message }], { dryRun: false });
}
