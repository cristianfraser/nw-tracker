import { ingestJobSlot, ingestSchedulerEnabled, ingestUnitOfJob, unknownUnitOfJob, MANUAL_ENQUEUED_BY, enqueueIngestRun, enqueueIngestUnitRun } from "./ingestRunScheduler.js";
import { markIngestRunSkipped, type IngestRunRow } from "./ingestRuns.js";
import { currentJobQueueDecision } from "./jobQueueExecutor.js";
import { cancelJob, ingestRunKindOfJob, jobById, jobPayload, listJobsByStatus, listRecentFinishedJobs, storedJobSteps, type JobRow } from "./jobQueue.js";
import { enqueueClaimedJob, type ClaimedJobPayload } from "./jobClaims.js";
import { leaseExpiresAt, type JobWaitReason } from "./jobQueuePolicy.js";
import { appMessagesByJob, type AppMessageRow } from "./appMessages.js";
import { db } from "./db.js";
import { notifyJobQueue } from "./jobQueueSignal.js";
import { median } from "./median.js";
import { HOURLY_UNITS_MOVED_TO_MAIL, MAIL_POLL_UNITS, POLL_UNITS, ingestRunPlannedUnitSchema, ingestRunProgressSchema } from "nw-tracker-contracts";
import type { ActivityRail, JobStepView, JobTriageConditionView } from "nw-tracker-contracts/dto/sync";
import { conditionTriageJobResultSchema, type TriageVerdict } from "nw-tracker-contracts/requests/conditionFindings";
import { parseJsonWith } from "nw-tracker-contracts/formats/json";
import { activityRails } from "./activityRail.js";
import { chileWallClockAt } from "./chileDate.js";

/**
 * The job queue as the Activity page shows it (docs/job-queue-plan.md, phase 4): what runs,
 * what waits and why, recent history, and which actions each row allows. The server words
 * nothing: the wait reason is structured and the client translates it.
 */

/** A job kind as an i18n slug (`ingest.nightly` → `ingest_nightly`): i18n keys cannot hold dots. */
function kindSlug(kind: string): string {
  return kind.replace(/\./g, "_");
}

export type JobWaitView =
  | { code: "not_before"; at: string }
  | { code: "resource"; resource: string; held_by: { id: number; kind_slug: string } }
  | { code: "exclusive"; held_by: { id: number; kind_slug: string } }
  | { code: "draining"; for_job: { id: number; kind_slug: string } }
  | { code: "busy"; held_by: { id: number; kind_slug: string } }
  | { code: "after"; job: { id: number; kind_slug: string } };

export type JobView = {
  id: number;
  kind_slug: string;
  status: JobRow["status"];
  reason: string;
  enqueued_by: string;
  resources: string[];
  worker: string | null;
  created_at: string;
  not_before: string | null;
  started_at: string | null;
  finished_at: string | null;
  heartbeat_at: string | null;
  lease_expires_at: string | null;
  /** What the worker last said it is doing (the test gate's step), while running. */
  progress: string | null;
  error: string | null;
  waiting: JobWaitView | null;
  /** The commit (7 characters) of a test gate or deploy, the label of a unit run's unit; null for other kinds. */
  subject: string | null;
  /** Present on a unit run whose unit this version does not know: `subject` is then its stored id. */
  unit_unknown?: true;
  steps: JobStepView[] | null;
  step_count: { done: number; total: number } | null;
  /** The ingest run this job is (its outcome), when it has one. */
  ingest_run: { id: number; status: string; failed_steps: number | null } | null;
  /** The messages this job caused (`app_messages.job_id`), oldest first. */
  messages: AppMessageRow[];
  /** A finished condition triage job's conditions and the findings it stored; null for other kinds and before it reported. */
  triage: JobTriageConditionView[] | null;
  /** How many of `messages` are notifications, and how many of those report a condition still open. */
  notification_count: number;
  open_notification_count: number;
  can_cancel: boolean;
  can_retry: boolean;
};

export type JobQueuePayload = {
  scheduler_enabled: boolean;
  running: JobView[];
  queued: JobView[];
  recent: JobView[];
  /** How many of `recent` the page shows before «Show more…» (the rest are folded). */
  recent_shown: number;
  /** Every listed job's id in the order the page draws them: arrival order, newest first, whatever the state. */
  order: number[];
  /** The page's «Now»: running jobs, then queued ones, each in arrival order, oldest first. */
  now: number[];
  /** «Now»'s linked rail (`activityRails`): lanes, and each line's cells by job id. */
  now_rail: { lanes: number; rails: Record<number, ActivityRail> };
  /** The page's «Latest»: the finished jobs of `recent` by Chile day, newest first. */
  recent_days: { day: string; ids: number[] }[];
  /** «Latest»'s linked rail, drawn within each day; `lanes` the same as `now_rail.lanes`. */
  recent_rail: { lanes: number; rails: Record<number, ActivityRail> };
};

/** Finished jobs the page shows before «Show more…»; running and waiting jobs always show. */
const RECENT_SHOWN = 5;

export function jobWaitView(r: JobWaitReason): JobWaitView {
  switch (r.code) {
    case "not_before":
      return r;
    case "resource":
      return { code: "resource", resource: r.resource, held_by: { id: r.held_by.id, kind_slug: kindSlug(r.held_by.kind) } };
    case "exclusive":
      return { code: "exclusive", held_by: { id: r.held_by.id, kind_slug: kindSlug(r.held_by.kind) } };
    case "draining":
      return { code: "draining", for_job: { id: r.for_job.id, kind_slug: kindSlug(r.for_job.kind) } };
    case "busy":
      return { code: "busy", held_by: { id: r.held_by.id, kind_slug: kindSlug(r.held_by.kind) } };
    case "after":
      return { code: "after", job: { id: r.job.id, kind_slug: kindSlug(r.job.kind) } };
  }
}

/**
 * A job's steps as its worker last heartbeated them (the gate's checks), with the count of those
 * done (passed or failed); a step still running once the job ended (failed elsewhere, lost, cancelled) is `stopped`.
 * The running step says how long it has run and what it usually takes.
 */
function jobStepsView(j: Pick<JobRow, "id" | "kind" | "status" | "steps_json">, now: Date): Pick<JobView, "steps" | "step_count"> {
  const stored = storedJobSteps(j);
  if (stored == null) return { steps: null, step_count: null };
  const usual = stored.some((st) => st.state === "running") && j.status === "running" ? usualStepSeconds(j.kind) : null;
  const steps = stored.map((st): JobStepView => {
    const running = st.state === "running" && j.status === "running";
    return {
      name: st.name,
      state: st.state === "running" && !running ? "stopped" : st.state,
      seconds: st.seconds,
      elapsed_seconds: running && st.started_at !== undefined ? Math.max(0, (now.getTime() - Date.parse(st.started_at)) / 1000) : null,
      usual_seconds: running ? (usual?.get(st.name) ?? null) : null,
    };
  });
  return { steps, step_count: stepCount(stored) };
}

function stepCount(steps: readonly { state: string }[]): { done: number; total: number } {
  return { done: steps.filter((st) => st.state === "passed" || st.state === "failed").length, total: steps.length };
}

/** A step's usual time is read off this many of its kind's latest good jobs, and only with at least so many. */
const USUAL_STEP_JOBS = 20;
const USUAL_STEP_MIN_JOBS = 3;

/** What each step of a job kind usually takes, by name: the median, which one slow run does not move. */
function usualStepSeconds(kind: string): Map<string, number> {
  const rows = db
    .prepare(`SELECT id, steps_json FROM jobs WHERE kind = ? AND status = 'done' AND steps_json IS NOT NULL ORDER BY id DESC LIMIT ?`)
    .all(kind, USUAL_STEP_JOBS) as Pick<JobRow, "id" | "steps_json">[];
  const taken = new Map<string, number[]>();
  for (const st of rows.flatMap((r) => storedJobSteps(r) ?? [])) {
    if (st.state === "passed" && st.seconds != null) taken.set(st.name, [...(taken.get(st.name) ?? []), st.seconds]);
  }
  const usual = new Map<string, number>();
  for (const [name, seconds] of taken) {
    if (seconds.length < USUAL_STEP_MIN_JOBS) continue;
    usual.set(name, median(seconds));
  }
  return usual;
}

/** How far a job got (`JobView.step_count`): its own steps, else its ingest run's units in flight. */
export function jobStepCount(j: Pick<JobRow, "id" | "steps_json">, run: JobIngestRun | undefined): JobView["step_count"] {
  const steps = storedJobSteps(j);
  return withRunUnitCount({ steps: null, step_count: steps && stepCount(steps) }, run).step_count;
}

/** An ingest job in flight counts its run's units where it has no steps of its own. */
function withRunUnitCount(view: Pick<JobView, "steps" | "step_count">, run: JobIngestRun | undefined): Pick<JobView, "steps" | "step_count"> {
  return view.step_count == null && run?.unit_count != null ? { ...view, step_count: run.unit_count } : view;
}

function ingestRunView(run: JobIngestRun | undefined): JobView["ingest_run"] {
  return run ? { id: run.id, status: run.status, failed_steps: run.failed_steps } : null;
}

/** A test gate's or deploy's commit, a unit run's unit label; null for other kinds. */
function jobSubject(j: JobRow): string | null {
  if (j.kind === "deploy" || j.kind === "deploy.gate") return jobPayload<ClaimedJobPayload>(j).sha.slice(0, 7);
  if (j.kind === "ingest.unit") {
    const unknown = unknownUnitOfJob(j);
    if (unknown != null) return unknown;
    const { poll, unit } = ingestUnitOfJob(j);
    // An hourly unit job from before the mail poll took its unit reads that unit's label there.
    const moved = poll === "hourly" && (HOURLY_UNITS_MOVED_TO_MAIL as readonly string[]).includes(unit);
    const units: Readonly<Record<string, { label: string }>> = moved ? MAIL_POLL_UNITS : POLL_UNITS[poll];
    const described = units[unit];
    if (!described) throw new Error(`Unit job ${j.id} names unit ${unit}, which ${poll} does not declare`);
    return described.label;
  }
  return null;
}

/** A job line's subject, with its mark when the subject is the id of a unit this version does not know. */
export function jobSubjectView(j: JobRow): Pick<JobView, "subject" | "unit_unknown"> {
  return { subject: jobSubject(j), ...(unknownUnitOfJob(j) != null ? { unit_unknown: true as const } : {}) };
}

/**
 * Which listed jobs are linked (docs/history/activity-timeline-plan.md §3): a job joined to the job it
 * waits for (`waits_for`: a deploy, its commit's test gate), whatever either's state, so a finished
 * pair stays joined; and a queued job whose wait names a running or due job (`held_by`, `for_job`).
 * Time waits name no job.
 */
export function jobLinks(jobs: readonly JobRow[], waiting: ReadonlyMap<number, JobWaitReason>): [number, number][] {
  const links: [number, number][] = [];
  for (const j of jobs) {
    if (j.waits_for != null) links.push([j.waits_for, j.id]);
    const w = j.status === "queued" ? waiting.get(j.id) : undefined;
    if (!w || w.code === "not_before" || w.code === "after") continue;
    links.push([w.code === "draining" ? w.for_job.id : w.held_by.id, j.id]);
  }
  return links;
}

/** The Chile day of a stored instant (an ISO string). */
function chileDayOfInstant(iso: string): string {
  return chileWallClockAt(new Date(iso)).ymd;
}

export type JobIngestRun = { id: number; status: string; failed_steps: number | null; unit_count: { done: number; total: number } | null };

/**
 * Each job's ingest run, with its units' count while it is in flight: of the units its feeder
 * planned, how many settled by its latest progress (the job line's «5/19»; the drawer draws the
 * graph itself). Null before the shape arrives and once the run has ended.
 */
export function ingestRunsByJob(ids: readonly number[]): Map<number, JobIngestRun> {
  if (!ids.length) return new Map();
  const rows = db
    .prepare(
      `SELECT id, job_id, status, failed_steps, planned_units_json, progress_json FROM ingest_runs
       WHERE job_id IN (${ids.map(() => "?").join(",")}) ORDER BY id`
    )
    .all(...ids) as (Pick<IngestRunRow, "id" | "status" | "failed_steps" | "planned_units_json" | "progress_json"> & { job_id: number })[];
  return new Map(
    rows.map((r) => {
      let unitCount: JobIngestRun["unit_count"] = null;
      if (r.status === "requested" && r.planned_units_json != null) {
        const total = parseJsonWith(ingestRunPlannedUnitSchema.array(), r.planned_units_json, `ingest run ${r.id} planned units`).length;
        const progress = r.progress_json == null ? null : parseJsonWith(ingestRunProgressSchema, r.progress_json, `ingest run ${r.id} progress`);
        unitCount = { done: (progress?.units ?? []).filter((u) => u.state !== "running").length, total };
      }
      return [r.job_id, { id: r.id, status: r.status, failed_steps: r.failed_steps, unit_count: unitCount }];
    })
  );
}

/**
 * A test gate can be retried only while it is the deploy agent's newest job: once a later gate or
 * deploy arrived, its commit is deployed or superseded, and a gate queued for it would wait until
 * it goes stale, claimed by nobody. The deploy that waited for this very gate (queued with it,
 * superseded when it failed) does not count.
 */
function gateIsNewestAgentJob(id: number): boolean {
  const later = db
    .prepare(`SELECT 1 FROM jobs WHERE id > ? AND kind IN ('deploy', 'deploy.gate') AND waits_for IS NOT ? LIMIT 1`)
    .get(id, id);
  return later === undefined;
}

/** A failed or lost ingest run (with the scheduler on), or the newest failed or lost test gate, can be queued again. */
function canRetry(j: JobRow, schedulerOn: boolean): boolean {
  if (j.status !== "failed" && j.status !== "lost") return false;
  if (j.kind === "deploy.gate") return gateIsNewestAgentJob(j.id);
  return schedulerOn && ingestRunKindOfJob(j.kind) != null && unknownUnitOfJob(j) == null;
}

/**
 * What each finished `condition.triage` job did with the conditions it took up (its stored
 * result), with the finding it stored for each: a triage reports through findings, not messages.
 */
function triageConditionsByJob(jobs: readonly JobRow[]): Map<number, JobTriageConditionView[]> {
  const out = new Map<number, JobTriageConditionView[]>();
  const reported = jobs.flatMap((j) => (j.kind === "condition.triage" && j.result_json != null ? [{ id: j.id, result_json: j.result_json }] : []));
  if (reported.length === 0) return out;
  const findings = db
    .prepare(
      `SELECT id, job_id, condition_key, verdict, summary FROM condition_findings
       WHERE job_id IN (${reported.map(() => "?").join(",")}) ORDER BY id`
    )
    .all(...reported.map((j) => j.id)) as { id: number; job_id: number; condition_key: string; verdict: TriageVerdict; summary: string }[];
  // One finding per condition and job; were there two, the newer one is what the job left.
  const byJobKey = new Map(findings.map((f) => [`${f.job_id}\u0000${f.condition_key}`, f]));
  for (const j of reported) {
    const result = parseJsonWith(conditionTriageJobResultSchema, j.result_json, `jobs.result_json of triage job ${j.id}`);
    out.set(
      j.id,
      result.conditions.map((c) => {
        const f = byJobKey.get(`${j.id}\u0000${c.key}`);
        return { key: c.key, outcome: c.outcome, detail: c.detail, finding: f ? { id: f.id, verdict: f.verdict, summary: f.summary } : null };
      })
    );
  }
  return out;
}

export function buildJobQueuePayload(now: Date, recentLimit = 20): JobQueuePayload {
  const decision = currentJobQueueDecision(now);
  const waiting = new Map(decision.waiting.map((w) => [w.job.id, w.reason]));
  const running = listJobsByStatus("running");
  const queued = listJobsByStatus("queued");
  const recent = listRecentFinishedJobs(recentLimit);
  const ids = [...running, ...queued, ...recent].map((j) => j.id);
  const runs = ingestRunsByJob(ids);
  const messages = appMessagesByJob(ids);
  const triage = triageConditionsByJob([...running, ...queued, ...recent]);
  const schedulerOn = ingestSchedulerEnabled();
  const view = (j: JobRow): JobView => {
    const own = messages.get(j.id)!;
    const notifications = own.filter((m) => m.kind === "notification");
    return {
      id: j.id,
      kind_slug: kindSlug(j.kind),
      status: j.status,
      reason: j.reason,
      enqueued_by: j.enqueued_by,
      // json-ok: resources_json is written by jobQueue.ts, which checks it on every read of the job
      resources: JSON.parse(j.resources_json) as string[],
      worker: j.worker,
      created_at: j.created_at,
      not_before: j.not_before,
      started_at: j.started_at,
      finished_at: j.finished_at,
      heartbeat_at: j.heartbeat_at,
      lease_expires_at:
        j.status === "running"
          ? new Date(leaseExpiresAt({ id: j.id, kind: j.kind, resources: [], claimed_at: j.claimed_at, heartbeat_at: j.heartbeat_at, lease_ms: j.lease_ms })).toISOString()
          : null,
      progress: j.status === "running" ? j.progress : null,
      error: j.error,
      waiting: j.status === "queued" && waiting.has(j.id) ? jobWaitView(waiting.get(j.id)!) : null,
      ...jobSubjectView(j),
      ...withRunUnitCount(jobStepsView(j, now), runs.get(j.id)),
      ingest_run: ingestRunView(runs.get(j.id)),
      messages: own,
      triage: triage.get(j.id) ?? null,
      notification_count: notifications.length,
      open_notification_count: notifications.filter((m) => m.condition_key != null && m.resolved_at == null).length,
      can_cancel: j.status === "queued",
      can_retry: canRetry(j, schedulerOn),
    };
  };
  const live = [...running, ...queued];
  const nowIds = live.map((j) => j.id);
  const runningIds = new Set(running.map((j) => j.id));
  const queuedIds = new Set(queued.map((j) => j.id));
  const rail = activityRails(nowIds, jobLinks(live, waiting), runningIds, queuedIds);
  const recentDays: { day: string; ids: number[] }[] = [];
  for (const j of recent) {
    const day = chileDayOfInstant(j.finished_at ?? j.created_at);
    const last = recentDays[recentDays.length - 1];
    if (last?.day === day) last.ids.push(j.id);
    else recentDays.push({ day, ids: [j.id] });
  }
  // «Latest» links a deploy to the test gate it came from, within its day.
  const recentById = new Map(recent.map((j) => [j.id, j]));
  const dayRails = recentDays.map((d) => {
    const rows = d.ids.flatMap((id) => recentById.get(id) ?? []);
    return { ids: d.ids, ...activityRails(d.ids, jobLinks(rows, waiting), runningIds, queuedIds) };
  });
  const lanes = Math.max(rail.lanes, ...dayRails.map((d) => d.lanes));
  return {
    scheduler_enabled: schedulerOn,
    now: nowIds,
    now_rail: { lanes, rails: Object.fromEntries(nowIds.map((id, i) => [id, rail.rails[i] ?? []])) },
    recent_days: recentDays,
    recent_rail: { lanes, rails: Object.fromEntries(dayRails.flatMap((d) => d.ids.map((id, i) => [id, d.rails[i] ?? []]))) },
    running: running.map(view),
    queued: queued.map(view),
    recent: recent.map(view),
    recent_shown: Math.min(RECENT_SHOWN, recent.length),
    // Ids are assigned on arrival.
    order: ids.slice().sort((a, b) => b - a),
  };
}

export type JobActionOutcome = { ok: true } | { ok: false; status: 404 | 409; message: string };

/** Cancel a queued job (a running one is in a worker's hands). A cancelled slot is not queued again. */
export function cancelQueuedJob(id: number, now: Date): JobActionOutcome {
  const job = jobById(id);
  if (!job) return { ok: false, status: 404, message: `No job ${id}` };
  if (!cancelJob(id, now)) return { ok: false, status: 409, message: `Job ${id} is ${job.status}; only a queued job can be cancelled` };
  const ingestKind = ingestRunKindOfJob(job.kind);
  // A unit job has no run row until it is dispatched.
  if (ingestKind && ingestKind !== "unit") markIngestRunSkipped(ingestKind, ingestJobSlot(job), "cancelled by hand", id);
  console.log(`job-queue: ${job.kind} job ${id} cancelled by hand`);
  notifyJobQueue();
  return { ok: true };
}

/** Who queued a job from the page (a test gate retried by hand). */
const MANUAL_GATE_ENQUEUED_BY = "manual";

/**
 * Queue a failed or lost ingest run again, as a manual run (it starts as soon as the service is
 * free); or a failed or lost test gate, for the same commit: the deploy agent tests a commit whose
 * tests failed again when a queued gate job names it (docs/history/deploy-gate-job-plan.md).
 */
export function retryJob(id: number, now: Date): JobActionOutcome {
  const job = jobById(id);
  if (!job) return { ok: false, status: 404, message: `No job ${id}` };
  if (job.kind === "deploy.gate") {
    if (!canRetry(job, false)) {
      return { ok: false, status: 409, message: `Job ${id} (${job.kind}, ${job.status}) cannot be retried; only the newest failed or lost test gate can` };
    }
    const { sha } = jobPayload<ClaimedJobPayload>(job);
    const { job: queued } = enqueueClaimedJob({ kind: "deploy.gate", sha, reason: `manual: retest of job ${id}` }, now, MANUAL_GATE_ENQUEUED_BY);
    console.log(`job-queue: ${job.kind} job ${id} retried as job ${queued.id}`);
    return { ok: true };
  }
  const ingestKind = ingestRunKindOfJob(job.kind);
  if (!ingestKind || (job.status !== "failed" && job.status !== "lost")) {
    return { ok: false, status: 409, message: `Job ${id} (${job.kind}, ${job.status}) cannot be retried; only a failed or lost ingest run can` };
  }
  if (!ingestSchedulerEnabled()) return { ok: false, status: 409, message: "The ingest scheduler is off on this server instance." };
  const unknownUnit = unknownUnitOfJob(job);
  if (unknownUnit != null) {
    return { ok: false, status: 409, message: `Job ${id} names unit ${unknownUnit}, which this version does not know; it cannot be retried` };
  }
  const { job: queued } =
    ingestKind === "unit"
      ? enqueueIngestUnitRun(ingestUnitOfJob(job).poll, ingestUnitOfJob(job).unit, now)
      : enqueueIngestRun(ingestKind, now, `manual: retry of job ${id}`, MANUAL_ENQUEUED_BY, now, true);
  console.log(`job-queue: ${job.kind} job ${id} retried as job ${queued.id}`);
  return { ok: true };
}
