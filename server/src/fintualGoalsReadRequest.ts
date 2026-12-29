/**
 * Asks ingest for a read of Fintual's goals: the unit the full sources poll runs them in, alone, queued
 * like any ingest run. The global sync asks while the `fintual` source is stale, at its own cadence, and
 * the answer is applied when it arrives (`fintualGoalsApply.ts`).
 */
import { FINTUAL_GOALS_UNIT } from "nw-tracker-contracts";
import { serverConfig } from "./config.js";
import { enqueueJob, ingestUnitJobKey, unfinishedByDedupeKey } from "./jobQueue.js";
import { notifyJobQueue } from "./jobQueueSignal.js";

const READ_BY_HAND = "npm run import:fintual-goals -w nw-tracker-ingest -- --apply";

/** What was asked, for the sync's log; `asked` false where this instance starts no ingest run. */
export function requestFintualGoalsRead(now: Date, dryRun: boolean): { asked: boolean; message: string } {
  if (dryRun) return { asked: false, message: "the goals would be asked of ingest" };
  if (!serverConfig().ingestScheduler) {
    return { asked: false, message: `the goals are not read: this server starts no ingest run (INGEST_SCHEDULER_ENABLED). By hand: ${READ_BY_HAND}` };
  }
  const key = ingestUnitJobKey("nightly", FINTUAL_GOALS_UNIT);
  // One that waits or runs is this read: left as it is, since a new request would take a person's for the sync's.
  const asked = unfinishedByDedupeKey(key);
  if (asked) return { asked: true, message: `the goals' read is ${asked.status} already as job ${asked.id}` };
  const { job } = enqueueJob(
    {
      kind: "ingest.unit",
      dedupe_key: key,
      payload: { slot: now.toISOString(), poll: "nightly", unit: FINTUAL_GOALS_UNIT },
      enqueued_by: "scheduler",
      reason: "the goals' evening read (global sync)",
      not_before: now,
      stale_after: null,
    },
    now
  );
  notifyJobQueue();
  return { asked: true, message: `the goals' read was queued as job ${job.id}` };
}
