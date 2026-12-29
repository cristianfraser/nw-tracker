import { insertAppMessage } from "./appMessages.js";
import { CONDITION_TRIAGE_KIND, recordLostTriageJob } from "./conditionTriage/triageQueue.js";
import { serverConfig } from "./config.js";
import { requestSourceSwitches } from "./ingestFeeder.js";
import { dispatchIngestJob, ingestJobSlot, requestFeederRun, type IngestDispatchContext } from "./ingestRunScheduler.js";
import { markIngestRunLostForJob, markIngestRunSkipped } from "./ingestRuns.js";
import { JOB_KINDS, isJobKind, type JobKind } from "./jobKinds.js";
import {
  ingestRunKindOfJob,
  deferQueuedJob,
  jobById,
  listJobsByStatus,
  markJobLost,
  releaseJob,
  queuedForPolicy,
  runningForPolicy,
  supersedeJob,
  type JobRow,
} from "./jobQueue.js";
import { settleJobQueueConditions } from "./jobQueueConditions.js";
import { DISPATCH_FAILURE_RETRY_MS, pickNextJobs, type JobQueueDecision } from "./jobQueuePolicy.js";
import { onJobQueueChange } from "./jobQueueSignal.js";
import { reportRuntimeError } from "./runtimeErrors.js";
import { ScheduledJob, atStartThen, nextAlignedMs } from "./schedulerKernel.js";

/**
 * The job queue's executor (docs/job-queue-plan.md), a job on the scheduler kernel: every 30 s on
 * the wall clock, and at once when a producer enqueues or a worker completes (`notifyJobQueue`;
 * a change during a run runs it once more right after), it asks `pickNextJobs` what may start and
 * acts on it — writes off jobs whose lease ran out, supersedes stale ones, and dispatches the jobs
 * the server starts itself (`JOB_DISPATCHERS`). Jobs an outside worker claims (a deploy) are never
 * dispatched here: the claim endpoint grants them (`jobClaims.ts`). On with
 * `JOB_QUEUE_EXECUTOR_ENABLED`, which defaults to the ingest scheduler's flag (`config.ts`) — the
 * primary instance.
 */

const TICK_MS = 30_000;

export type JobQueueTickContext = IngestDispatchContext;

type ExecutorJobKind = { [K in JobKind]: (typeof JOB_KINDS)[K]["dispatch"] extends "executor" ? K : never }[JobKind];

/** How the executor starts each kind it dispatches itself: one entry per `executor` kind of `JOB_KINDS`. */
const JOB_DISPATCHERS: { readonly [K in ExecutorJobKind]: (job: JobRow, now: Date, ctx: JobQueueTickContext) => Promise<unknown> } = {
  "ingest.nightly": dispatchIngestJob,
  "ingest.hourly": dispatchIngestJob,
  "ingest.unit": dispatchIngestJob,
  "ingest.mail": dispatchIngestJob,
};

/** One line per decision, for the log. */
export function describeJobQueueDecision(d: JobQueueDecision): string {
  const parts = [
    ...d.start.map((j) => `start ${j.kind} ${j.id}`),
    ...d.waiting.map((w) => `wait ${w.job.kind} ${w.job.id} (${w.reason.code})`),
    ...d.superseded.map((j) => `supersede ${j.kind} ${j.id}`),
    ...d.orphaned.map((o) => `orphaned ${o.job.kind} ${o.job.id} (${o.after.kind} ${o.after.id} ${o.after.status})`),
    ...d.lost.map((j) => `lost ${j.kind} ${j.id}`),
  ];
  return parts.length ? parts.join("; ") : "idle";
}

export function currentJobQueueDecision(now: Date): JobQueueDecision {
  return pickNextJobs(queuedForPolicy(listJobsByStatus("queued")), runningForPolicy(listJobsByStatus("running")), now);
}

function writeOffLost(job: JobRow, now: Date): void {
  const minutes = Math.round(job.lease_ms / 60_000);
  const error = `no heartbeat from ${job.worker ?? "its worker"} for ${minutes} min`;
  if (!markJobLost(job.id, now, error)) return;
  console.log(`job-queue: ${job.kind} job ${job.id} written off as lost — ${error}`);
  if (ingestRunKindOfJob(job.kind)) {
    markIngestRunLostForJob(job.id, error, now);
    return;
  }
  // A lost triage job counts against each condition it held (docs/condition-triage-plan.md §1.6).
  if (job.kind === CONDITION_TRIAGE_KIND) recordLostTriageJob(job, error);
  insertAppMessage(
    "notification",
    `Job lost: ${job.kind}`,
    `The ${job.kind} job ${job.id} (${job.reason}) stopped reporting: ${error}. The queue has moved on; check the worker's log.`,
    { jobId: job.id }
  );
}

function writeOffStale(job: JobRow, now: Date): void {
  const error = "stale: its time passed while it waited";
  if (!supersedeJob(job.id, now, error)) return;
  console.log(`job-queue: ${job.kind} job ${job.id} superseded — ${error}`);
  const ingestKind = ingestRunKindOfJob(job.kind);
  // A unit job has no run row until it is dispatched (and is never stale).
  if (ingestKind && ingestKind !== "unit") markIngestRunSkipped(ingestKind, ingestJobSlot(job), `superseded while queued (${job.reason})`, job.id);
}

/** A queued job whose job it waited for ended other than done (a deploy whose tests failed): never started. */
function writeOffOrphaned(job: JobRow, after: JobQueueDecision["orphaned"][number]["after"], now: Date): void {
  const error = `${after.kind} job ${after.id}, which it waited for, ended ${after.status}`;
  if (!supersedeJob(job.id, now, error)) return;
  console.log(`job-queue: ${job.kind} job ${job.id} superseded — ${error}`);
}

function requireJob(id: number): JobRow {
  const job = jobById(id);
  if (!job) throw new Error(`Job ${id} is gone: the decision listed it, the table has no row`);
  return job;
}

async function startJob(id: number, now: Date, ctx: JobQueueTickContext): Promise<void> {
  const job = requireJob(id);
  if (!isJobKind(job.kind)) throw new Error(`Job ${job.id} has an unknown kind: ${job.kind}`);
  const kind = job.kind;
  if (JOB_KINDS[kind].dispatch === "claim") return;
  await JOB_DISPATCHERS[kind as ExecutorJobKind](job, now, ctx);
}

/**
 * A job whose start threw leaves the way free for the rest: one of an unknown kind can never run
 * and is superseded; one claimed by the throwing start goes back to the queue (a dispatcher may
 * have done so already); one still queued waits {@link DISPATCH_FAILURE_RETRY_MS} — a not-before
 * wait holds no resource, so the jobs behind it start on the next tick.
 */
function setAsideFailedStart(id: number, now: Date, err: unknown): void {
  const job = jobById(id);
  if (!job) return;
  const error = `start failed: ${err instanceof Error ? err.message : String(err)}`.slice(0, 300);
  if (!isJobKind(job.kind)) {
    if (job.status === "queued") supersedeJob(job.id, now, error);
    return;
  }
  const retryAt = new Date(now.getTime() + DISPATCH_FAILURE_RETRY_MS);
  if (job.status === "running") releaseJob(job.id, retryAt, error);
  else if (job.status === "queued") deferQueuedJob(job.id, retryAt, error);
}

/**
 * Runs one of the tick's steps for one job, so a job that throws (a broken row, a dispatcher's
 * bug) is recorded at `site` (`runtimeErrors.ts`) and the tick goes on with the others.
 */
async function forEachJob<T extends { id: number; kind: string }>(
  jobs: readonly T[],
  site: (job: T) => string,
  step: (job: T) => void | Promise<void>,
  onError?: (job: T, err: unknown) => void
): Promise<void> {
  for (const j of jobs) {
    try {
      await step(j);
    } catch (e) {
      reportRuntimeError(site(j), e);
      try {
        onError?.(j, e);
      } catch (e2) {
        reportRuntimeError(`queue:set-aside:${j.kind}`, e2);
      }
    }
  }
}

/** One executor step. Returns the decision it acted on. */
export async function jobQueueTick(now: Date, ctx: JobQueueTickContext): Promise<JobQueueDecision> {
  const decision = currentJobQueueDecision(now);
  await forEachJob(decision.lost, (j) => `queue:write-off:${j.kind}`, (j) => writeOffLost(requireJob(j.id), now));
  await forEachJob(decision.superseded, (j) => `queue:supersede:${j.kind}`, (j) => writeOffStale(requireJob(j.id), now));
  await forEachJob(
    decision.orphaned.map((o) => ({ id: o.job.id, kind: o.job.kind, after: o.after })),
    (o) => `queue:supersede:${o.kind}`,
    (o) => writeOffOrphaned(requireJob(o.id), o.after, now)
  );
  await forEachJob(
    decision.start,
    (j) => `queue:dispatch:${j.kind}`,
    (j) => startJob(j.id, now, ctx),
    (j, e) => setAsideFailedStart(j.id, now, e)
  );
  // Read after the dispatches: what still runs long, or still waits, once this tick acted.
  try {
    settleJobQueueConditions(now);
  } catch (e) {
    reportRuntimeError("queue:conditions", e);
  }
  return decision;
}

const ctx: JobQueueTickContext = { request: (r) => requestFeederRun(r), switches: () => requestSourceSwitches(), notified: new Set() };
let lastLine = "";

const executorJob = new ScheduledJob({
  name: "job-queue",
  enabled: () => serverConfig().jobQueueExecutor,
  next: atStartThen((nowMs) => nextAlignedMs(nowMs, TICK_MS)),
  whileRunning: "again",
  run: async () => {
    try {
      const line = describeJobQueueDecision(await jobQueueTick(new Date(), ctx));
      if (line !== lastLine && line !== "idle") console.log(`job-queue: ${line}`);
      lastLine = line;
      return "ok";
    } catch (err) {
      console.log(`job-queue: tick failed — ${err instanceof Error ? err.message : String(err)}`);
      return "failed";
    }
  },
});

export function startJobQueueExecutor(): void {
  if (executorJob.isEnabled || !executorJob.start()) return;
  onJobQueueChange(() => setImmediate(() => executorJob.trigger()));
  console.log(`job-queue: executor on (tick ${TICK_MS / 1000} s)`);
}
