/**
 * The `condition.triage` queue job (docs/condition-triage-plan.md §1.2, §1.5, §1.6): enqueued by the
 * 07:40 Chile pick (flag `CONDITION_TRIAGE_ENABLED`) and by «Investigate now», claimed by the triage
 * worker agent, which asks for a snapshot (with the conditions to look at), reports each condition's
 * outcome on completion, and gives way to a deploy between conditions.
 */
import fs from "node:fs";
import path from "node:path";
import {
  CONDITION_TRIAGE_CONDITION_KEY,
  conditionTriageJobPayloadSchema,
  conditionTriageJobResultSchema,
  type ConditionReviewRequest,
  type ConditionTriageJobPayload,
  type ConditionTriageSnapshotResponse,
  type ConditionTriageTarget,
} from "nw-tracker-contracts/requests/conditionFindings";
import type { ConditionTriageState } from "nw-tracker-contracts/dto";
import { hasOpenAppMessage, insertAppMessage, resolveAppMessages } from "../appMessages.js";
import { chileCalendarAddDays, chileCalendarTodayYmd, chileWallClockAt, dateAtTimeZoneWallClock } from "../chileDate.js";
import { serverConfig } from "../config.js";
import { db } from "../db.js";
import { createDbSnapshot } from "../dbSnapshot.js";
import { InputError } from "../inputError.js";
import { enqueueJob, jobById, jobPayload, listJobsByStatus, queuedByDedupeKey, type JobRow } from "../jobQueue.js";
import { notifyJobQueue } from "../jobQueueSignal.js";
import { changeLogHeadId } from "../markInputChanges.js";
import { ScheduledJob } from "../schedulerKernel.js";
import { recordScheduledJobRun, scheduledJobLastRunAt } from "../scheduledJobRuns.js";
import { conditionTriageTier } from "./families/index.js";
import { latestFindingOfEpisode, openEpisode, recordTriageAttempt } from "./findings.js";
import { failReviewsLeftBuilding, reviewIsBuilding } from "./reviews.js";
import { conditionTriageDir } from "./triageDir.js";
import { loadPickInputs, pickConditionsToTriage } from "./picker.js";

export const CONDITION_TRIAGE_KIND = "condition.triage";
/** The pick's hour and minute, Chile: after the nightly, the daily snapshot and the 07:30 hourly. */
const PICK_HOUR = 7;
const PICK_MINUTE = 40;
/** A yielded condition is queued again this long after the job gave way to a deploy. */
const YIELD_RETRY_MS = 30 * 60_000;


/**
 * Queues the triage job, or adds keys to the one waiting (the queue's coalescing replaces a payload,
 * so the keys are merged here first). `manual` keys are taken whatever their finding says.
 */
export function enqueueConditionTriage(
  input: { keys: readonly string[]; manual: boolean; reason: string; notBefore?: Date | null; reviews?: readonly ConditionReviewRequest[] },
  now: Date
): JobRow {
  for (const k of input.keys) {
    if (conditionTriageTier(k) === "none") throw new InputError(`condition ${k} is not one the triage investigates`);
  }
  const waiting = queuedByDedupeKey(CONDITION_TRIAGE_KIND);
  const before: ConditionTriageJobPayload = waiting
    ? conditionTriageJobPayloadSchema.parse(jobPayload(waiting))
    : { keys: [], manual_keys: [], reviews: [] };
  const reviews = [...before.reviews];
  for (const r of input.reviews ?? []) {
    if (!reviews.some((x) => x.finding_id === r.finding_id && x.option_id === r.option_id)) reviews.push(r);
  }
  const payload: ConditionTriageJobPayload = {
    keys: input.manual ? before.keys : union(before.keys, input.keys),
    manual_keys: input.manual ? union(before.manual_keys, input.keys) : before.manual_keys,
    reviews,
  };
  // A coalesced job keeps what it was queued for: its reason joins the waiting one's, and a key asked for by hand keeps it manual.
  const reason = waiting && waiting.reason !== input.reason ? `${waiting.reason}; ${input.reason}` : input.reason;
  const { job } = enqueueJob(
    {
      kind: CONDITION_TRIAGE_KIND,
      dedupe_key: CONDITION_TRIAGE_KIND,
      payload,
      enqueued_by: input.manual || payload.manual_keys.length > 0 || waiting?.enqueued_by === "manual" ? "manual" : "condition-triage",
      reason,
      // A manual key (or a review the user asked for) starts the waiting job at once; a coalesced job keeps the earliest start.
      not_before: input.manual ? null : (input.notBefore ?? null),
    },
    now
  );
  notifyJobQueue();
  return job;
}

function union(a: readonly string[], b: readonly string[]): string[] {
  return [...new Set([...a, ...b])];
}

/** «Investigate now» on one open condition. */
export function investigateNow(key: string, now: Date): JobRow {
  if (!openEpisode(key)) throw new InputError(`condition ${key} is not open`, 409);
  return enqueueConditionTriage({ keys: [key], manual: true, reason: `manual: investigate ${key}` }, now);
}

/** Whether a triage job waits or runs for `key` (shown on the attention row). */
export function triageStateOfKey(key: string): ConditionTriageState {
  for (const status of ["running", "queued"] as const) {
    for (const j of listJobsByStatus(status)) {
      if (j.kind !== CONDITION_TRIAGE_KIND) continue;
      const p = conditionTriageJobPayloadSchema.parse(jobPayload(j));
      // A running job's payload names what it was asked; the pick may add none of them.
      if (p.keys.includes(key) || p.manual_keys.includes(key)) return status;
    }
  }
  return null;
}

/** True while a deploy or its test gate waits: the worker completes its job before the next condition. */
export function triageShouldYield(): boolean {
  return listJobsByStatus("queued").some((j) => j.kind === "deploy" || j.kind === "deploy.gate");
}

function requireTriageJob(jobId: number): JobRow {
  const job = jobById(jobId);
  if (!job || job.kind !== CONDITION_TRIAGE_KIND) throw new InputError(`job ${jobId} is not a condition triage job`, 404);
  if (job.status !== "running") throw new InputError(`job ${jobId} is ${job.status}, not running`, 409);
  return job;
}

/** The conditions a running job takes up now: its payload's keys, picked again against today's findings. */
export function triageTargetsOfJob(job: JobRow, now: Date): ConditionTriageTarget[] {
  const p = conditionTriageJobPayloadSchema.parse(jobPayload(job));
  const asked = new Set([...p.keys, ...p.manual_keys]);
  const inputs = loadPickInputs(now, p.manual_keys);
  // Only the asked keys compete for the job's places: a key queued again later is not crowded out.
  return pickConditionsToTriage({ ...inputs, open: inputs.open.filter((c) => asked.has(c.key)) }).map((c) => ({
    key: c.key,
    episode_message_id: c.episode_message_id,
    newest_message_id: c.newest_message_id,
    reason: c.reason,
    disclosure: latestFindingOfEpisode(c.episode_message_id)?.disclosure_choice === "real" ? ("real" as const) : ("synthetic" as const),
  }));
}

/**
 * `POST /api/conditions/triage/snapshot`: a fresh snapshot for the job, in the triage folder (emptied
 * first), proven by `quick_check`, with the change log's head and the conditions to look at.
 */
/** The folder a job's snapshot and work copies live in, emptied at each snapshot (the reviews' folder is beside it). */
export function conditionTriageWorkDir(): string {
  return path.join(conditionTriageDir(), "work");
}

export async function takeTriageSnapshot(jobId: number, now: Date): Promise<ConditionTriageSnapshotResponse> {
  const job = requireTriageJob(jobId);
  const dir = conditionTriageWorkDir();
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const head = changeLogHeadId();
  const snap = await createDbSnapshot({ destDir: dir, label: `condition-triage-${jobId}` });
  const reviews = conditionTriageJobPayloadSchema.parse(jobPayload(job)).reviews.filter((r) => reviewIsBuilding(r.finding_id, r.option_id));
  return { path: snap.path, taken_at: now.toISOString(), change_head: head, targets: triageTargetsOfJob(job, now), reviews };
}

/**
 * The job's databases in the work folder (the snapshot of the live database, the work copies, the
 * reproductions; files only, the call folders stay until the next snapshot), removed once the job
 * ends however it ends: two copies of the real database must not wait a day for the next snapshot.
 */
export function removeTriageWorkFiles(): number {
  const dir = conditionTriageWorkDir();
  if (!fs.existsSync(dir)) return 0;
  let removed = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() && !(entry.isDirectory() && entry.name.startsWith("prompt-"))) continue;
    fs.rmSync(path.join(dir, entry.name), { recursive: true, force: true });
    removed += 1;
  }
  return removed;
}

/** A triage job written off as lost: an attempt that failed on each open condition its payload names. */
export function recordLostTriageJob(job: JobRow, error: string): void {
  removeTriageWorkFiles();
  const p = conditionTriageJobPayloadSchema.parse(jobPayload(job));
  for (const key of union(p.keys, p.manual_keys)) {
    const episode = openEpisode(key);
    if (episode) recordTriageAttempt({ key, episodeMessageId: episode.episode_message_id, jobId: job.id, outcome: "failed", detail: `job lost: ${error}` });
  }
  failReviewsLeftBuilding(p.reviews, `job ${job.id} lost: ${error}`);
}

/**
 * A completed triage job (`completeClaimedJob`): each condition's outcome becomes an attempt (a
 * finding is its own record), yielded ones are queued again in 30 minutes, and the triage's own
 * condition is raised or resolved.
 */
export function onConditionTriageJobComplete(job: JobRow, request: { ok: boolean; result: Record<string, unknown> | null; error: string | null }, now: Date): void {
  removeTriageWorkFiles();
  const result = request.result == null ? null : conditionTriageJobResultSchema.parse(request.result);
  for (const c of result?.conditions ?? []) {
    if (c.outcome === "finding") continue;
    recordTriageAttempt({ key: c.key, episodeMessageId: c.episode_message_id, jobId: job.id, outcome: c.outcome, detail: c.detail });
  }
  const yielded = (result?.conditions ?? []).filter((c) => c.outcome === "yielded").map((c) => c.key);
  // A review the job did not reach: built by the next job when it gave way to a deploy, else failed.
  const asked = conditionTriageJobPayloadSchema.parse(jobPayload(job)).reviews.filter((r) => reviewIsBuilding(r.finding_id, r.option_id));
  const gaveWay = request.ok && result?.yielded === true;
  if (!gaveWay) failReviewsLeftBuilding(asked, request.ok ? `job ${job.id} ended without building it` : `job ${job.id} failed: ${result?.failure ?? request.error ?? "no reason"}`);
  if (yielded.length > 0 || (gaveWay && asked.length > 0)) {
    enqueueConditionTriage(
      {
        keys: yielded,
        manual: false,
        reason: `yielded to a deploy in job ${job.id}`,
        notBefore: new Date(now.getTime() + YIELD_RETRY_MS),
        reviews: gaveWay ? asked : [],
      },
      now
    );
  }
  if (!request.ok) {
    const why = result?.failure ?? request.error ?? "the worker gave no reason";
    if (!hasOpenAppMessage(CONDITION_TRIAGE_CONDITION_KEY)) {
      insertAppMessage("notification", "Condition triage failed", why, { conditionKey: CONDITION_TRIAGE_CONDITION_KEY, jobId: job.id });
    }
    return;
  }
  if (noFindingTwoDaysRunning(now) && !hasOpenAppMessage(CONDITION_TRIAGE_CONDITION_KEY)) {
    insertAppMessage(
      "notification",
      "Condition triage failed",
      "No triage job has stored a finding for two Chile days in a row while conditions were waiting (usage limit, timeouts or answers that fail the schema).",
      { conditionKey: CONDITION_TRIAGE_CONDITION_KEY, jobId: job.id }
    );
    return;
  }
  // A skipped condition is no failure: its episode closed, or the shadow period sends nothing.
  const failedSome = (result?.conditions ?? []).some((c) => c.outcome === "failed" || c.outcome === "no_answer");
  if (!failedSome) resolveAppMessages(CONDITION_TRIAGE_CONDITION_KEY);
}

/**
 * True when conditions waited on two Chile days in a row (an attempt without an answer each day) and
 * no finding was stored on either day.
 */
function noFindingTwoDaysRunning(now: Date): boolean {
  const today = chileWallClockAt(now).ymd;
  const days = [chileCalendarAddDays(today, -1), today];
  const chileDay = (at: string) => chileWallClockAt(new Date(`${at.replace(" ", "T")}Z`)).ymd;
  const since = `${chileCalendarAddDays(today, -3)} 00:00:00`;
  const tried = new Set(
    (db.prepare(`SELECT created_at FROM condition_triage_attempts WHERE outcome = 'no_answer' AND created_at >= ?`).all(since) as { created_at: string }[]).map(
      (r) => chileDay(r.created_at)
    )
  );
  const found = new Set(
    (db.prepare(`SELECT created_at FROM condition_findings WHERE created_at >= ?`).all(since) as { created_at: string }[]).map((r) => chileDay(r.created_at))
  );
  return days.every((d) => tried.has(d) && !found.has(d));
}

/** The 07:40 Chile pick: queue the job when any condition is due. */
export function runConditionTriagePick(now: Date): string {
  const picked = pickConditionsToTriage(loadPickInputs(now));
  if (picked.length === 0) return "nothing to triage";
  enqueueConditionTriage({ keys: picked.map((p) => p.key), manual: false, reason: `07:40 pick: ${picked.length} condition(s)` }, now);
  return `queued ${picked.length} condition(s)`;
}

/**
 * When the pick next runs: today's slot while ahead; past it, at once when today's pick has not
 * run (a server down at 07:40 catches up on boot); else tomorrow's slot. `lastPickYmd` is the Chile
 * day of the stored last pick, so a restart later in the day does not pick again.
 */
export function nextConditionTriagePickAtMs(input: { nowMs: number; todayYmd: string; lastPickYmd: string | null }): number {
  const slot = (ymd: string) => dateAtTimeZoneWallClock(ymd, PICK_HOUR, PICK_MINUTE, "America/Santiago").getTime();
  const todaySlot = slot(input.todayYmd);
  if (input.nowMs < todaySlot) return todaySlot;
  if (input.lastPickYmd !== input.todayYmd) return input.nowMs;
  return slot(chileCalendarAddDays(input.todayYmd, 1));
}

/** The Chile day the pick last ran (`scheduled_job_last_runs`), or null when it never has. */
function lastPickChileDay(): string | null {
  const at = scheduledJobLastRunAt("condition_triage_pick");
  return at == null ? null : chileWallClockAt(new Date(`${at.replace(" ", "T")}Z`)).ymd;
}

const pickJob = new ScheduledJob({
  name: "condition-triage-pick",
  enabled: () => serverConfig().conditionTriage,
  next: (nowMs) => nextConditionTriagePickAtMs({ nowMs, todayYmd: chileCalendarTodayYmd(), lastPickYmd: lastPickChileDay() }),
  run: async () => {
    // Recorded first: a pick that throws waits for tomorrow's slot (the kernel's streak reports it).
    recordScheduledJobRun("condition_triage_pick");
    console.log(`condition-triage: ${runConditionTriagePick(new Date())}`);
    return "ok";
  },
});

export function startConditionTriagePick(): void {
  if (pickJob.isEnabled) return;
  if (!serverConfig().conditionTriage) {
    console.log("condition-triage: pick disabled (CONDITION_TRIAGE_ENABLED=0, background jobs off, or the demo)");
    return;
  }
  pickJob.start();
}
