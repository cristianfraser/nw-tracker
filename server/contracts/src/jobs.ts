import { z } from "zod";

/**
 * The job queue's worker side (docs/job-queue-plan.md). A worker holding a running job tells the
 * server it is alive, or the job's lease runs out and it is written off as lost. A worker outside
 * the server (the deploy agent) enqueues its job, claims it when the queue grants it, and
 * completes it.
 *
 *   worker → server  POST /api/jobs                      JobEnqueueRequest  → { job }
 *   worker → server  POST /api/jobs/claim                JobClaimRequest    → { job | null, waiting }
 *   worker → server  POST /api/jobs/<job_id>/heartbeat   JobHeartbeatRequest → 200 | 409 job_not_running
 *   worker → server  POST /api/jobs/<job_id>/complete    JobCompleteRequest → { job }
 *
 * Ingest runs are not enqueued or completed here: the server queues them itself and their run
 * report (`runs.ts`) completes the job.
 */

export const JOBS_API_PATH = "/api/jobs";

/** How often a worker heartbeats; the ingest jobs' lease is five of these. */
export const JOB_HEARTBEAT_INTERVAL_MS = 60_000;

export function jobHeartbeatPath(jobId: number): string {
  return `${JOBS_API_PATH}/${jobId}/heartbeat`;
}

/**
 * Kinds an outside worker claims and completes: the deploy, the test gate run before it, and the
 * condition triage (docs/condition-triage-plan.md §1.2), which the server itself enqueues.
 */
export const CLAIMED_JOB_KINDS = ["deploy", "deploy.gate", "condition.triage"] as const;
export type ClaimedJobKind = (typeof CLAIMED_JOB_KINDS)[number];

/** Kinds an outside worker may enqueue (`POST /api/jobs`): only the deploy agent's. */
export const WORKER_ENQUEUED_JOB_KINDS = ["deploy", "deploy.gate"] as const;

export const jobEnqueueRequestSchema = z
  .object({
    kind: z.enum(WORKER_ENQUEUED_JOB_KINDS),
    /** The commit to deploy or test (a full sha); a second enqueue while one waits moves the target. */
    sha: z.string().regex(/^[0-9a-f]{40}$/),
    reason: z.string().min(1),
  })
  .strict();
export type JobEnqueueRequest = z.infer<typeof jobEnqueueRequestSchema>;

/** A heartbeat may say what the worker is doing now (the test gate's step), shown on the job's row. */
export const jobHeartbeatRequestSchema = z.object({ progress: z.string().min(1).max(200).optional() }).strict();
export type JobHeartbeatRequest = z.infer<typeof jobHeartbeatRequestSchema>;

export const jobClaimRequestSchema = z.object({ kind: z.enum(CLAIMED_JOB_KINDS), worker: z.string().min(1) }).strict();
export type JobClaimRequest = z.infer<typeof jobClaimRequestSchema>;

export const jobCompleteRequestSchema = z
  .object({ ok: z.boolean(), result: z.record(z.string(), z.unknown()).nullable().default(null), error: z.string().nullable().default(null) })
  .strict();
export type JobCompleteRequest = z.infer<typeof jobCompleteRequestSchema>;
