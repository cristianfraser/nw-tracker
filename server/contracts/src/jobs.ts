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

/** One step of a job that reports its steps (the test gate's checks), as its worker last saw it. */
export const jobStepSchema = z
  .object({
    name: z.string().min(1).max(120),
    state: z.enum(["pending", "running", "passed", "failed"]),
    /** A passed step's duration. */
    seconds: z.number().int().nonnegative().nullable(),
  })
  .strict();
export type JobStep = z.infer<typeof jobStepSchema>;

export const jobStepsSchema = z.array(jobStepSchema).min(1).max(40);

/**
 * The step list as the server keeps it (`jobs.steps_json`): `started_at` is when a heartbeat first
 * named the step running, stamped by the server; absent on a step never seen running and on rows
 * stored before it was kept.
 */
export const storedJobStepsSchema = z.array(jobStepSchema.extend({ started_at: z.string().optional() })).min(1).max(40);
export type StoredJobStep = z.infer<typeof storedJobStepsSchema>[number];

/**
 * A heartbeat may say what the worker is doing now (the test gate's step), shown on the job's row,
 * and its whole step list, each step's state (the gate's checklist in the Activity drawer).
 */
export const jobHeartbeatRequestSchema = z
  .object({ progress: z.string().min(1).max(200).optional(), steps: jobStepsSchema.optional() })
  .strict();
export type JobHeartbeatRequest = z.infer<typeof jobHeartbeatRequestSchema>;

export const jobClaimRequestSchema = z.object({ kind: z.enum(CLAIMED_JOB_KINDS), worker: z.string().min(1) }).strict();
export type JobClaimRequest = z.infer<typeof jobClaimRequestSchema>;

export const jobCompleteRequestSchema = z
  .object({ ok: z.boolean(), result: z.record(z.string(), z.unknown()).nullable().default(null), error: z.string().nullable().default(null) })
  .strict();
export type JobCompleteRequest = z.infer<typeof jobCompleteRequestSchema>;
