import type { ClaimedJobKind, JobCompleteRequest, JobEnqueueRequest } from "nw-tracker-contracts";
import { conditionTriageJobResultSchema } from "nw-tracker-contracts/requests/conditionFindings";
import { CONDITION_TRIAGE_KIND, onConditionTriageJobComplete } from "./conditionTriage/triageQueue.js";
import { currentJobQueueDecision } from "./jobQueueExecutor.js";
import { JOB_KINDS, isJobKind } from "./jobKinds.js";
import {
  claimJob,
  completeJob,
  enqueueJob,
  jobById,
  listJobsByStatus,
  newestJobForSha,
  restartStaleClockOfDependents,
  type JobRow,
} from "./jobQueue.js";
import { describeJobWait } from "./jobQueuePolicy.js";
import { notifyJobQueue } from "./jobQueueSignal.js";
import { InputError } from "./inputError.js";

/**
 * Jobs an outside worker runs (docs/job-queue-plan.md): the deploy agent
 * (`scripts/server-deploy.sh`), which tests a commit (`deploy.gate`, docs/history/deploy-gate-job-plan.md)
 * and then deploys it (`deploy`). It enqueues, then claims; the claim is granted only when
 * `pickNextJobs` would start the job — for a deploy, when nothing else runs (`server-restart`); for
 * the test gate, when no other job runs. The agent queues a commit's deploy as soon as its gate is
 * granted: the deploy waits for that gate (`waits_for`), so the queue shows it behind its tests,
 * not due (it drains nothing) until they pass, and drops it if they do not.
 */

/**
 * A waiting deploy or test gate is re-enqueued by the agent on every run (every 3 minutes); one the
 * agent stopped asking for goes stale after this long, so a dead agent cannot hold the queue drained.
 */
export const DEPLOY_STALE_AFTER_MS = 15 * 60_000;

/** The commit a deploy or test-gate job is for. */
export type ClaimedJobPayload = { sha: string };

export const DEPLOY_AGENT_ENQUEUED_BY = "deploy-agent";

/**
 * The test gate a commit's deploy waits for: the commit's newest gate job while it is running (the
 * agent queues the deploy right after the gate is granted) or done; none when the newest is still
 * queued (a Retry no run has claimed: a `--skip-tests` deploy must not wait for it), failed, was
 * lost or set aside, or the commit has none.
 */
function deployGateFor(sha: string): number | null {
  const gate = newestJobForSha("deploy.gate", sha);
  return gate && (gate.status === "running" || gate.status === "done") ? gate.id : null;
}

/** Enqueue (or move the target of) the agent's queued job of that kind; its dedupe key is the kind. */
export function enqueueClaimedJob(
  request: JobEnqueueRequest,
  now: Date,
  enqueuedBy: string = DEPLOY_AGENT_ENQUEUED_BY
): { job: JobRow; coalesced: boolean } {
  const out = enqueueJob(
    {
      kind: request.kind,
      dedupe_key: request.kind,
      payload: { sha: request.sha } satisfies ClaimedJobPayload,
      enqueued_by: enqueuedBy,
      reason: request.reason,
      stale_after: new Date(now.getTime() + DEPLOY_STALE_AFTER_MS),
      waits_for: request.kind === "deploy" ? deployGateFor(request.sha) : null,
    },
    now
  );
  notifyJobQueue();
  return out;
}

export type ClaimAnswer = { job: JobRow | null; waiting: string | null };

/** Claim the queued job of `kind` if the queue lets it start now; otherwise say why it waits. */
export function claimNextJob(kind: ClaimedJobKind, worker: string, now: Date): ClaimAnswer {
  const decision = currentJobQueueDecision(now);
  const grant = decision.start.find((j) => j.kind === kind);
  if (grant && claimJob(grant.id, worker, now)) {
    console.log(`job-queue: ${kind} job ${grant.id} claimed by ${worker}`);
    notifyJobQueue();
    return { job: jobById(grant.id), waiting: null };
  }
  const wait = decision.waiting.find((w) => w.job.kind === kind);
  if (wait) return { job: null, waiting: describeJobWait(wait.reason) };
  if (decision.superseded.some((j) => j.kind === kind)) return { job: null, waiting: "the queued job went stale" };
  const orphaned = decision.orphaned.find((o) => o.job.kind === kind);
  if (orphaned) return { job: null, waiting: `${orphaned.after.kind} job ${orphaned.after.id}, which it waited for, ended ${orphaned.after.status}` };
  const running = listJobsByStatus("running").find((j) => j.kind === kind);
  return { job: null, waiting: running ? `${kind} job ${running.id} is already running` : `no ${kind} job is queued` };
}

/** The outside worker's report. Only for kinds an outside worker claims; ingest runs report through their run. */
export function completeClaimedJob(id: number, request: JobCompleteRequest, now: Date): JobRow {
  const job = jobById(id);
  if (!job) throw new Error(`No job ${id}`);
  if (!isJobKind(job.kind) || JOB_KINDS[job.kind].dispatch !== "claim") {
    throw new InputError(`Job ${id} (${job.kind}) is not completed by an outside worker`, 409);
  }
  const triage = job.kind === CONDITION_TRIAGE_KIND;
  if (triage && request.result != null) {
    const r = conditionTriageJobResultSchema.safeParse(request.result);
    if (!r.success) throw new InputError(`Job ${id}: not a condition triage result (${r.error.issues[0]?.message ?? "invalid"})`);
  }
  const done = completeJob(id, { ok: request.ok, result: request.result ?? undefined, error: request.error }, now);
  // A deploy queued behind this gate waited for it, not for the agent: its 15 minutes start now.
  if (done.status === "done") restartStaleClockOfDependents(id, new Date(now.getTime() + DEPLOY_STALE_AFTER_MS));
  if (triage) onConditionTriageJobComplete(job, request, now);
  console.log(`job-queue: ${job.kind} job ${id} ${done.status}${request.error ? ` — ${request.error}` : ""}`);
  notifyJobQueue();
  return done;
}
