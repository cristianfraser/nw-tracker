import { storedJobStepsSchema, type IngestRunKind, type JobStep, type StoredJobStep } from "nw-tracker-contracts";
import { parseJsonWith } from "nw-tracker-contracts/formats/json";
import { db } from "./db.js";
import { EXCLUSIVE_RESOURCE, coalesceQueued, leaseExpiresAt, type JobStatus, type QueuedJob, type RunningJob } from "./jobQueuePolicy.js";

/**
 * The `jobs` table (migration 246, docs/job-queue-plan.md): enqueue (coalescing by dedupe key),
 * claim, heartbeat, complete. Every state change is a single guarded UPDATE in an IMMEDIATE
 * transaction, so a job starts at most once per attempt whoever races for it. Which job may start
 * is `pickNextJobs`' call, never this module's.
 */

/** The one ingest service runs one run at a time: held by every ingest job. */
export const INGEST_SERVICE_RESOURCE = "ingest-service";

/**
 * How each kind of job behaves in the queue — the one table the queue, the executor, the import
 * sync page and the ingest scheduler read (2026-11-07). `dispatch`: `executor` — the server
 * dispatches it (`jobQueueExecutor.ts`), `claim` — an outside worker claims it (the deploy
 * agent). `ingest`: the ingest run kind it is, or null.
 */
export type JobKindDefinition = {
  priority: number;
  resources: readonly string[];
  /** A running job silent for this long is `lost`. */
  lease_ms: number;
  dispatch: "executor" | "claim";
  ingest: IngestRunKind | null;
  /** Starts only when no other job runs, and holds nothing once running (`pickNextJobs`). */
  starts_when_idle?: boolean;
};

export const JOB_KINDS = {
  "ingest.nightly": {
    priority: 50,
    resources: [INGEST_SERVICE_RESOURCE],
    lease_ms: 5 * 60_000,
    dispatch: "executor",
    ingest: "nightly",
  },
  "ingest.hourly": {
    priority: 40,
    resources: [INGEST_SERVICE_RESOURCE],
    lease_ms: 5 * 60_000,
    dispatch: "executor",
    ingest: "hourly",
  },
  // The mail poll: queued only when the ingest service's probe found a mail command due, so it
  // runs between the polls (it never holds the service for long) and gives way to both.
  "ingest.mail": {
    priority: 30,
    resources: [INGEST_SERVICE_RESOURCE],
    lease_ms: 5 * 60_000,
    dispatch: "executor",
    ingest: "mail",
  },
  // One unit of a poll, run alone by hand (docs/ingest-diagnostics-plan.md, part 4): beside no other ingest run.
  "ingest.unit": {
    priority: 45,
    resources: [INGEST_SERVICE_RESOURCE],
    lease_ms: 5 * 60_000,
    dispatch: "executor",
    ingest: "unit",
  },
  deploy: { priority: 100, resources: [EXCLUSIVE_RESOURCE], lease_ms: 20 * 60_000, dispatch: "claim", ingest: null },
  // The deploy agent's test run of a commit before its deploy (docs/history/deploy-gate-job-plan.md): it
  // takes every core, so it starts only when nothing runs, but ingest runs may start beside it.
  "deploy.gate": { priority: 10, resources: [], lease_ms: 5 * 60_000, dispatch: "claim", ingest: null, starts_when_idle: true },
  // The condition triage worker (docs/condition-triage-plan.md §1.2): reads a snapshot copy, so it
  // holds nothing and runs beside any ingest run; it gives way to a deploy between conditions.
  "condition.triage": { priority: 5, resources: [], lease_ms: 5 * 60_000, dispatch: "claim", ingest: null },
} as const satisfies Record<string, JobKindDefinition>;

export type JobKind = keyof typeof JOB_KINDS;

export function isJobKind(kind: string): kind is JobKind {
  return Object.hasOwn(JOB_KINDS, kind);
}

/** The ingest run kind a job is, or null for a job that is not an ingest run. */
export function ingestRunKindOfJob(kind: string): IngestRunKind | null {
  return isJobKind(kind) ? JOB_KINDS[kind].ingest : null;
}

/** The job kind of an ingest run kind. */
export function jobKindForIngestRun(kind: IngestRunKind): JobKind {
  const found = (Object.keys(JOB_KINDS) as JobKind[]).find((k) => JOB_KINDS[k].ingest === kind);
  if (!found) throw new Error(`No job kind runs ingest ${kind}`);
  return found;
}

export type JobRow = {
  id: number;
  kind: string;
  dedupe_key: string | null;
  payload_json: string;
  status: JobStatus;
  priority: number;
  not_before: string | null;
  stale_after: string | null;
  resources_json: string;
  worker: string | null;
  claimed_at: string | null;
  heartbeat_at: string | null;
  lease_ms: number;
  attempt: number;
  enqueued_by: string;
  reason: string;
  result_json: string | null;
  error: string | null;
  /** What the worker last said it is doing (heartbeat), while running. */
  progress: string | null;
  steps_json: string | null;
  /** The job this one waits for (migration 461): a deploy, its commit's test gate. */
  waits_for: number | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
};

export type EnqueueJob = {
  kind: JobKind;
  dedupe_key: string | null;
  payload: unknown;
  enqueued_by: string;
  reason: string;
  not_before?: Date | null;
  stale_after?: Date | null;
  /** The job it waits for: not due while that one is queued or running, superseded if it ends other than done. */
  waits_for?: number | null;
};

function resources(row: JobRow): string[] {
  // json-ok: an array of strings is checked below, else it throws
  const parsed: unknown = JSON.parse(row.resources_json);
  if (!Array.isArray(parsed) || !parsed.every((r) => typeof r === "string")) {
    throw new Error(`Job ${row.id} has unreadable resources: ${row.resources_json}`);
  }
  return parsed;
}

export function jobPayload<T = unknown>(row: JobRow): T {
  // json-ok: payload_json is this module's own JSON.stringify of the enqueued payload
  return JSON.parse(row.payload_json) as T;
}

export function jobById(id: number): JobRow | null {
  return (db.prepare(`SELECT * FROM jobs WHERE id = ?`).get(id) as JobRow | undefined) ?? null;
}

export function queuedByDedupeKey(key: string): JobRow | null {
  return (db.prepare(`SELECT * FROM jobs WHERE status = 'queued' AND dedupe_key = ?`).get(key) as JobRow | undefined) ?? null;
}

/**
 * Add a job, or update the queued job with the same dedupe key (`coalesceQueued`). A running job
 * with that key is left alone: the new one queues behind it.
 */
export function enqueueJob(input: EnqueueJob, now: Date): { job: JobRow; coalesced: boolean } {
  const def: JobKindDefinition = JOB_KINDS[input.kind];
  const incoming = {
    payload_json: JSON.stringify(input.payload ?? {}),
    reason: input.reason,
    enqueued_by: input.enqueued_by,
    priority: def.priority,
    not_before: input.not_before ? input.not_before.toISOString() : null,
    stale_after: input.stale_after ? input.stale_after.toISOString() : null,
    waits_for: input.waits_for ?? null,
  };
  return db.transaction(() => {
    const existing = input.dedupe_key ? queuedByDedupeKey(input.dedupe_key) : null;
    if (existing) {
      const merged = coalesceQueued(existing, incoming);
      db.prepare(
        `UPDATE jobs SET payload_json = ?, reason = ?, enqueued_by = ?, priority = ?, not_before = ?, stale_after = ?, waits_for = ?
         WHERE id = ? AND status = 'queued'`
      ).run(
        merged.payload_json,
        merged.reason,
        merged.enqueued_by,
        merged.priority,
        merged.not_before,
        merged.stale_after,
        merged.waits_for,
        existing.id
      );
      return { job: jobById(existing.id)!, coalesced: true };
    }
    const row = db
      .prepare(
        `INSERT INTO jobs (kind, dedupe_key, payload_json, status, priority, not_before, stale_after, resources_json,
           lease_ms, enqueued_by, reason, waits_for, created_at)
         VALUES (?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`
      )
      .get(
        input.kind,
        input.dedupe_key,
        incoming.payload_json,
        incoming.priority,
        incoming.not_before,
        incoming.stale_after,
        JSON.stringify(def.resources),
        def.lease_ms,
        incoming.enqueued_by,
        incoming.reason,
        incoming.waits_for,
        now.toISOString()
      ) as { id: number };
    return { job: jobById(row.id)!, coalesced: false };
  }).immediate();
}

export function listJobsByStatus(status: JobStatus): JobRow[] {
  return db.prepare(`SELECT * FROM jobs WHERE status = ? ORDER BY id`).all(status) as JobRow[];
}

function startsWhenIdle(def: JobKindDefinition): boolean {
  return def.starts_when_idle === true;
}

export function queuedForPolicy(rows: readonly JobRow[]): QueuedJob[] {
  return rows.map((r) => {
    const dep = r.waits_for == null ? null : jobById(r.waits_for);
    return {
      id: r.id,
      kind: r.kind,
      priority: r.priority,
      not_before: r.not_before,
      stale_after: r.stale_after,
      resources: resources(r),
      starts_when_idle: isJobKind(r.kind) && startsWhenIdle(JOB_KINDS[r.kind]),
      // A job it waited for that is gone (deleted: ON DELETE SET NULL) leaves it waiting for nothing.
      waits_for: dep ? { id: dep.id, kind: dep.kind, status: dep.status } : null,
      created_at: r.created_at,
    };
  });
}

/** The newest job of `kind` whose payload names commit `sha` (the deploy agent's gate of a commit). */
export function newestJobForSha(kind: JobKind, sha: string): JobRow | null {
  return (
    (db
      .prepare(`SELECT * FROM jobs WHERE kind = ? AND json_extract(payload_json, '$.sha') = ? ORDER BY id DESC LIMIT 1`)
      .get(kind, sha) as JobRow | undefined) ?? null
  );
}

/**
 * The queued jobs waiting for job `id` go stale `staleAfter` from now on, not from when they were
 * queued: the job they waited for (a test gate) has just passed, and the wait was not theirs to keep
 * fresh.
 */
export function restartStaleClockOfDependents(id: number, staleAfter: Date): void {
  db.prepare(`UPDATE jobs SET stale_after = ? WHERE status = 'queued' AND waits_for = ? AND stale_after IS NOT NULL`).run(
    staleAfter.toISOString(),
    id
  );
}

export function runningForPolicy(rows: readonly JobRow[]): RunningJob[] {
  return rows.map((r) => ({
    id: r.id,
    kind: r.kind,
    resources: resources(r),
    claimed_at: r.claimed_at,
    heartbeat_at: r.heartbeat_at,
    lease_ms: r.lease_ms,
  }));
}

/** queued → running for `worker`. False when someone else got there first (or it is no longer queued). */
export function claimJob(id: number, worker: string, now: Date): boolean {
  const at = now.toISOString();
  return (
    db
      .prepare(
        `UPDATE jobs SET status = 'running', worker = ?, claimed_at = ?, heartbeat_at = ?, started_at = ?, error = NULL, progress = NULL, steps_json = NULL
         WHERE id = ? AND status = 'queued'`
      )
      .run(worker, at, at, at, id).changes === 1
  );
}

/** A job's stored step list; null when it reports none. */
export function storedJobSteps(j: Pick<JobRow, "id" | "steps_json">): StoredJobStep[] | null {
  return j.steps_json == null ? null : parseJsonWith(storedJobStepsSchema, j.steps_json, `jobs.steps_json of job ${j.id}`);
}

/** The steps a heartbeat reports, each keeping the start on file; one first seen running starts now. */
function stampStepStarts(steps: readonly JobStep[], before: readonly StoredJobStep[], now: Date): StoredJobStep[] {
  const startedAt = new Map(before.map((st) => [st.name, st.started_at]));
  return steps.map((st) => {
    const started = startedAt.get(st.name) ?? (st.state === "running" ? now.toISOString() : undefined);
    return started === undefined ? { ...st } : { ...st, started_at: started };
  });
}

/**
 * A running job's worker is alive. False when the job is not running (finished, written off as
 * lost) or its lease has already run out: the policy counts that job as lost from that instant
 * (another job, a deploy included, may have started since), so a late heartbeat must not bring
 * it back. Its report is still taken (`completeJob`). `progress`, when given, is what the worker is
 * doing now (shown on the job's row) and `steps` its step list (the gate's checklist); a heartbeat
 * without either keeps the last one.
 */
export function heartbeatJob(id: number, now: Date, progress?: string, steps?: readonly JobStep[]): boolean {
  const job = jobById(id);
  if (!job || job.status !== "running") return false;
  const [running] = runningForPolicy([job]);
  if (!running || leaseExpiresAt(running) <= now.getTime()) return false;
  return (
    db
      .prepare(
        `UPDATE jobs SET heartbeat_at = ?, progress = COALESCE(?, progress), steps_json = COALESCE(?, steps_json)
         WHERE id = ? AND status = 'running'`
      )
      .run(now.toISOString(), progress ?? null, steps ? JSON.stringify(stampStepStarts(steps, storedJobSteps(job) ?? [], now)) : null, id).changes === 1
  );
}

/**
 * running → queued: the worker never took it (the ingest service was busy or did not answer).
 * Not an attempt; it starts again from `notBefore`.
 */
export function releaseJob(id: number, notBefore: Date, error: string): void {
  const changes = db
    .prepare(
      `UPDATE jobs SET status = 'queued', worker = NULL, claimed_at = NULL, heartbeat_at = NULL, started_at = NULL,
         not_before = ?, error = ?
       WHERE id = ? AND status = 'running'`
    )
    .run(notBefore.toISOString(), error, id).changes;
  if (changes !== 1) throw new Error(`Job ${id} is not running; cannot release it`);
}

/**
 * The worker's report. Accepted for a running job, for one written off as lost (a late report —
 * the work did happen), and for one released back to the queue after a request whose answer was
 * lost (the worker took it after all). Any other state throws.
 */
export function completeJob(id: number, outcome: { ok: boolean; result?: unknown; error?: string | null }, now: Date): JobRow {
  const job = jobById(id);
  if (!job) throw new Error(`No job ${id}`);
  if (job.status !== "running" && job.status !== "lost" && job.status !== "queued") {
    throw new Error(`Job ${id} is ${job.status}, not waiting for a report`);
  }
  db.prepare(
    `UPDATE jobs SET status = ?, result_json = ?, error = ?, finished_at = ?, started_at = COALESCE(started_at, ?)
     WHERE id = ?`
  ).run(
    outcome.ok ? "done" : "failed",
    outcome.result === undefined ? null : JSON.stringify(outcome.result),
    outcome.error ?? null,
    now.toISOString(),
    now.toISOString(),
    id
  );
  return jobById(id)!;
}

/**
 * A queued job whose start threw (a bug, not a busy worker) waits until `notBefore`: a not-before
 * wait holds no resource, so the jobs behind it start meanwhile. False when it is no longer queued.
 */
export function deferQueuedJob(id: number, notBefore: Date, error: string): boolean {
  return (
    db.prepare(`UPDATE jobs SET not_before = ?, error = ? WHERE id = ? AND status = 'queued'`).run(notBefore.toISOString(), error, id)
      .changes === 1
  );
}

export function markJobLost(id: number, now: Date, error: string): boolean {
  return (
    db
      .prepare(`UPDATE jobs SET status = 'lost', error = ?, finished_at = ? WHERE id = ? AND status = 'running'`)
      .run(error, now.toISOString(), id).changes === 1
  );
}

export function supersedeJob(id: number, now: Date, error: string): boolean {
  return (
    db
      .prepare(`UPDATE jobs SET status = 'superseded', error = ?, finished_at = ? WHERE id = ? AND status = 'queued'`)
      .run(error, now.toISOString(), id).changes === 1
  );
}

/** Only a queued job can be cancelled: a running one is in a worker's hands. */
export function cancelJob(id: number, now: Date): boolean {
  return (
    db
      .prepare(`UPDATE jobs SET status = 'cancelled', error = 'cancelled by hand', finished_at = ? WHERE id = ? AND status = 'queued'`)
      .run(now.toISOString(), id).changes === 1
  );
}

/** The finished jobs that arrived last, newest arrival first (ids are assigned on arrival). */
export function listRecentFinishedJobs(limit: number): JobRow[] {
  return db
    .prepare(`SELECT * FROM jobs WHERE status NOT IN ('queued', 'running') ORDER BY id DESC LIMIT ?`)
    .all(limit) as JobRow[];
}
