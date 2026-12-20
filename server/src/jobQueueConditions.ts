/**
 * Stuck jobs as conditions (docs/everything-attention-plan.md §2.4), read from the job rows on
 * every executor tick (`jobQueueExecutor.ts`):
 *
 * - `job-overdue:<kind>`: a running job whose worker still heartbeats past its kind's expected
 *   length ({@link JOB_OVERDUE_AFTER_MS}; the nightly 3 h, the hourly 90 min, a unit run 60 min;
 *   the deploy, the test gate and the triage have none: their leases are short and their agents
 *   report). A run with no overall deadline holds the ingest service and keeps every later run
 *   waiting. Ends when no job of the kind runs past it (completed, failed or lost).
 * - `job-waiting:<kind>`: a queued job not started {@link jobWaitingAfterMs} after it arrived
 *   (2 h for the hourly and unit runs, 3 h for any other kind), with the structured reason it waits
 *   on (`pickNextJobs`). Ends when no job of the kind waits that long (started, cancelled,
 *   superseded).
 *
 * Each is raised once while open. The jobs a key was raised for are kept in memory, so a condition
 * resolved by hand stays resolved for those jobs (a restart forgets them and raises it once more
 * while they are still stuck); a new stuck job of the kind raises it again.
 */
import { hasOpenAppMessage, insertAppMessage, openAppMessageKeys, resolveAppMessages } from "./appMessages.js";
import { JOB_KINDS, isJobKind, listJobsByStatus, queuedForPolicy, runningForPolicy, type JobKind, type JobRow } from "./jobQueue.js";
import { describeJobWait, leaseExpiresAt, pickNextJobs, type JobWaitReason } from "./jobQueuePolicy.js";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

const OVERDUE_PREFIX = "job-overdue:";
const WAITING_PREFIX = "job-waiting:";

/** How long a running job of each kind is expected to take; a kind not listed is never overdue. */
export const JOB_OVERDUE_AFTER_MS: Partial<Record<JobKind, number>> = {
  "ingest.nightly": 3 * HOUR_MS,
  "ingest.hourly": 90 * MINUTE_MS,
  "ingest.unit": 60 * MINUTE_MS,
  "ingest.mail": 30 * MINUTE_MS,
};

/** How long a queued job of `kind` may wait before it is a condition. */
export function jobWaitingAfterMs(kind: string): number {
  return kind === "ingest.hourly" || kind === "ingest.unit" || kind === "ingest.mail" ? 2 * HOUR_MS : 3 * HOUR_MS;
}

export function jobOverdueConditionKey(kind: string): string {
  return `${OVERDUE_PREFIX}${kind}`;
}

export function jobOverdueTitle(kind: string): string {
  return `Job running long: ${kind}`;
}

export function jobWaitingConditionKey(kind: string): string {
  return `${WAITING_PREFIX}${kind}`;
}

export function jobWaitingTitle(kind: string): string {
  return `Job waiting long: ${kind}`;
}

export type JobFacts = Pick<
  JobRow,
  "id" | "kind" | "reason" | "created_at" | "not_before" | "started_at" | "claimed_at" | "heartbeat_at" | "lease_ms" | "progress" | "error"
>;

export type OverdueJob = { job: JobFacts; since: string; running_ms: number; limit_ms: number };

/** `wait` is null for a job the queue would start now that has not started (a claim kind nobody claimed). */
export type LongWaitingJob = { job: JobFacts; since: string; waiting_ms: number; limit_ms: number; wait: JobWaitReason | null };

function ms(iso: string): number {
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) throw new Error(`Not an instant: ${iso}`);
  return t;
}

/**
 * When a queued job's wait started. A job the executor dispatches counts from its arrival: every
 * refusal (a busy or silent ingest service, a start that threw) moves its `not_before` on, so that
 * would never age; and none is queued for later (a slot is queued once due, a manual run now).
 * Any other kind counts from its `not_before` when it was queued for later.
 */
function waitingSince(job: JobFacts): string {
  const dispatchedHere = isJobKind(job.kind) && JOB_KINDS[job.kind].dispatch === "executor";
  if (dispatchedHere || job.not_before == null) return job.created_at;
  return ms(job.not_before) > ms(job.created_at) ? job.not_before : job.created_at;
}

/**
 * The running jobs past their kind's length whose lease has not run out (a lost one is the
 * queue's to write off), and the queued jobs waiting past their kind's limit. `waits` is the
 * queue's reason for each job it holds back (`pickNextJobs`); a queued job without one may start.
 */
export function findStuckJobs(input: {
  now: Date;
  running: readonly JobFacts[];
  queued: readonly JobFacts[];
  waits: ReadonlyMap<number, JobWaitReason>;
}): { overdue: OverdueJob[]; waiting: LongWaitingJob[] } {
  const t = input.now.getTime();
  const overdue: OverdueJob[] = [];
  for (const job of input.running) {
    const limit = isJobKind(job.kind) ? JOB_OVERDUE_AFTER_MS[job.kind] : undefined;
    if (limit == null) continue;
    if (leaseExpiresAt({ id: job.id, kind: job.kind, resources: [], claimed_at: job.claimed_at, heartbeat_at: job.heartbeat_at, lease_ms: job.lease_ms }) <= t) continue;
    const since = job.started_at ?? job.claimed_at;
    if (since == null) throw new Error(`Running job ${job.id} has no start`);
    const running = t - ms(since);
    if (running >= limit) overdue.push({ job, since, running_ms: running, limit_ms: limit });
  }
  const waiting: LongWaitingJob[] = [];
  for (const job of input.queued) {
    const since = waitingSince(job);
    const limit = jobWaitingAfterMs(job.kind);
    const waited = t - ms(since);
    if (waited >= limit) waiting.push({ job, since, waiting_ms: waited, limit_ms: limit, wait: input.waits.get(job.id) ?? null });
  }
  return { overdue, waiting };
}

/** «3 h 12 min», «45 min». */
function duration(msValue: number): string {
  const minutes = Math.floor(msValue / MINUTE_MS);
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (h === 0) return `${m} min`;
  return m === 0 ? `${h} h` : `${h} h ${m} min`;
}

function overdueBody(o: OverdueJob, count: number): string {
  const j = o.job;
  return (
    `The ${j.kind} job ${j.id} (${j.reason}) has run for ${duration(o.running_ms)} since ${o.since}, past the ` +
    `${duration(o.limit_ms)} a run of its kind takes, and its worker still reports (last at ${j.heartbeat_at ?? "its claim"}` +
    `${j.progress ? `; on: ${j.progress}` : ""}). While it runs, every job that needs what it holds waits.` +
    `${count > 1 ? ` ${count} ${j.kind} jobs are past that time.` : ""} It closes once no ${j.kind} job runs that long.`
  );
}

function waitText(w: LongWaitingJob): string {
  if (w.wait != null) return describeJobWait(w.wait);
  const claimed = isJobKind(w.job.kind) && JOB_KINDS[w.job.kind].dispatch === "claim";
  return claimed ? "it may start, but no worker has claimed it (is its agent running?)" : "it may start now";
}

function waitingBody(w: LongWaitingJob, count: number): string {
  const j = w.job;
  return (
    `The ${j.kind} job ${j.id} (${j.reason}) has waited ${duration(w.waiting_ms)} since ${w.since}, past the ` +
    `${duration(w.limit_ms)} a job of its kind may wait: ${waitText(w)}.` +
    `${j.error ? ` Its last start answered: ${j.error}.` : ""}` +
    `${count > 1 ? ` ${count} ${j.kind} jobs wait that long.` : ""} It closes once no ${j.kind} job waits that long.`
  );
}

/** For each key: the jobs it was raised for (or found while it was open), in this process. */
const seenByKey = new Map<string, Set<number>>();

function settleFamily<T extends { job: JobFacts }>(
  prefix: string,
  stuck: readonly T[],
  key: (kind: string) => string,
  title: (kind: string) => string,
  body: (first: T, count: number) => string
): void {
  const byKind = new Map<string, T[]>();
  for (const s of stuck) byKind.set(s.job.kind, [...(byKind.get(s.job.kind) ?? []), s]);
  for (const [kind, list] of byKind) {
    const k = key(kind);
    const seen = seenByKey.get(k) ?? new Set<number>();
    const fresh = list.some((s) => !seen.has(s.job.id));
    if (fresh && !hasOpenAppMessage(k)) {
      const first = list[0];
      if (first == null) throw new Error(`settleFamily: no job for ${k}`);
      insertAppMessage("notification", title(kind), body(first, list.length), { conditionKey: k, jobId: first.job.id });
    }
    for (const s of list) seen.add(s.job.id);
    seenByKey.set(k, seen);
  }
  const stillStuck = new Set([...byKind.keys()].map(key));
  for (const k of openAppMessageKeys(prefix)) {
    if (!stillStuck.has(k)) resolveAppMessages(k);
  }
  for (const k of [...seenByKey.keys()]) {
    if (k.startsWith(prefix) && !stillStuck.has(k)) seenByKey.delete(k);
  }
}

/**
 * Raises and resolves `job-overdue:<kind>` and `job-waiting:<kind>` from the job rows as they are
 * at `now` (the executor calls it after its dispatches).
 */
export function settleJobQueueConditions(now: Date): void {
  const running = listJobsByStatus("running");
  const queued = listJobsByStatus("queued");
  const decision = pickNextJobs(queuedForPolicy(queued), runningForPolicy(running), now);
  const superseded = new Set([...decision.superseded.map((j) => j.id), ...decision.orphaned.map((o) => o.job.id)]);
  const stuck = findStuckJobs({
    now,
    running,
    queued: queued.filter((j) => !superseded.has(j.id)),
    waits: new Map(decision.waiting.map((w) => [w.job.id, w.reason])),
  });
  settleFamily(OVERDUE_PREFIX, stuck.overdue, jobOverdueConditionKey, jobOverdueTitle, overdueBody);
  settleFamily(WAITING_PREFIX, stuck.waiting, jobWaitingConditionKey, jobWaitingTitle, waitingBody);
}
