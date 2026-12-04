/**
 * Outcome log for the unattended daily poll (the ingest service's runner, reported through
 * `completeIngestRun`).
 *
 * The run is deliberately fail-soft — one bank being down must not stop the others — which is
 * exactly what makes a silent failure possible: the log file grows, nothing surfaces, and a
 * broken fetch can go unnoticed for weeks while the app looks healthy. So every run records an
 * `app_messages` row: a failed run is a `notification` (unread badge in the app) under the
 * condition key {@link NIGHTLY_RUN_CONDITION_KEY}, open until a later clean run resolves it; a
 * clean run is a `log` that resolves the key — except a nightly run whose steps reported a notice
 * (a file the inbox organizer held), a keyless `notification` the user must see though nothing
 * failed. A notice never makes a step failed, so it is no outage, names no failed step and changes
 * no title. (An hourly poll's notices ride on its own notification, or get one of their own — see
 * `recordHourlyEmailRun`.)
 *
 * It also reports the gap since the last successful run, which catches the failure mode a
 * per-run status cannot: a run that never happened at all (Mac asleep or off at 22:00, agent
 * unloaded). `staleDailyRunDays` is the read side of that for any surface that wants to show it.
 *
 * The messages are for people: nothing reads state back from them. What a message decides from
 * earlier runs (the last successful nightly, the previous hourly poll) the caller reads from the
 * runs themselves (`ingest_runs`, `ingestRuns.ts`) and passes in.
 */
import { insertAppMessage, resolveAppMessages } from "./appMessages.js";
import { chileCalendarTodayYmd, chileWallClockAt } from "./chileDate.js";

export const DAILY_POLL_MESSAGE_TITLE = "Daily poll";
export const DAILY_POLL_FAILED_TITLE = "Daily poll failed";
/** The condition a failed nightly run's notification reports; a clean nightly run resolves it. */
export const NIGHTLY_RUN_CONDITION_KEY = "ingest:nightly";

// The hourly poll records under its own titles, so a person can tell the two runs apart.
export const HOURLY_POLL_MESSAGE_TITLE = "Hourly poll";
export const HOURLY_POLL_FAILED_TITLE = "Hourly poll failed";
/** The condition a failed hourly poll reports; a clean poll resolves it. */
export const HOURLY_RUN_CONDITION_KEY = "ingest:hourly";
/** The notices of an hourly poll whose own row is a log, as their own notification. */
export const HOURLY_POLL_NOTICES_TITLE = "Hourly poll notices";

export type DailyRunStep = {
  label: string;
  ok: boolean;
  /** Seconds the step took, when the runner measured it. */
  seconds?: number | null;
  /** Why the step failed, as the step reported it (listed under the step in the message). */
  problems?: string[];
  /** What the user should see although nothing failed (listed under the step; the run is a notification). */
  notices?: string[];
  /** The runner killed the step at its time limit (also `ok: false`). */
  timed_out?: boolean;
  /**
   * `log`: the step's atom declares its failure quiet (`ingest/src/runner/atoms.ts`): it is
   * recorded and listed, and decides nothing else (no badge, no outage). Only on a failed step.
   */
  failure?: "log";
  /** The unit of the run's shape it ran in (`ingest_runs.units_json`); absent before the run shape. */
  unit?: string;
  /** What the step staged or wrote, when it counted; absent when it reports no count. */
  found?: number;
  /** An import that found nothing staged, and why (`found` is 0). */
  nothing?: string;
};

/** How many notices the steps carry: any makes the run's message a notification. */
export function runNoticeCount(steps: readonly DailyRunStep[]): number {
  return steps.reduce((n, s) => n + (s.notices?.length ?? 0), 0);
}

/** An earlier run, as the decisions of a new run's message read it (`latestRecordedIngestRun`). */
export type PreviousRun = {
  /** When its outcome was recorded. */
  at: Date;
  succeeded: boolean;
  /** The labels of the steps that failed (none when it succeeded). */
  failedLabels: readonly string[];
};

/** How close to the previous run the scheduled run counts as a repeat and skips itself. */
export const DAILY_RUN_REPEAT_WINDOW_MINUTES = 60;

/**
 * The Chile day of an instant. Never the UTC day: 22:00 Chile is 01:00–02:00 the NEXT day in UTC,
 * so last night's run would read as today's.
 */
function chileYmd(at: Date): string {
  return chileWallClockAt(at).ymd;
}

function daysBetweenYmd(fromYmd: string, toYmd: string): number {
  const a = Date.parse(`${fromYmd}T00:00:00Z`);
  const b = Date.parse(`${toYmd}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
  return Math.round((b - a) / 86_400_000);
}

/**
 * Whole Chile days since the last SUCCESSFUL run (`lastSuccessAt`). Null when none was ever
 * recorded (nothing to be stale against yet). A value above 1 means at least one nightly run did
 * not complete.
 */
export function staleDailyRunDays(lastSuccessAt: Date | null, nowYmd = chileCalendarTodayYmd()): number | null {
  if (!lastSuccessAt) return null;
  return daysBetweenYmd(chileYmd(lastSuccessAt), nowYmd);
}

/**
 * A run that completed no step is a failure, never «0 step(s), all ok»: the runners record from an
 * EXIT trap, and a run killed during its first step (2026-09-08: the scraper's Chrome closed by
 * hand mid-fetch) reaches that trap with an empty list.
 */
export function runStepsSucceeded(steps: readonly DailyRunStep[]): boolean {
  return steps.length > 0 && steps.every((s) => s.ok);
}

/** A failed step whose atom declares its failure quiet. */
function isQuietFailure(step: DailyRunStep): boolean {
  return !step.ok && step.failure === "log";
}

/** The failed steps that count: every failure but the quiet ones. */
function loudFailures(steps: readonly DailyRunStep[]): DailyRunStep[] {
  return steps.filter((s) => !s.ok && !isQuietFailure(s));
}

/**
 * Whether a run counts as clean for what follows it: it ran steps and none failed except quiet
 * ones. The badge rule, the outage it may start and the keys it resolves read this; the run's own
 * title and status still say «failed» (`runStepsSucceeded`).
 */
export function runStepsLoudSucceeded(steps: readonly DailyRunStep[]): boolean {
  return steps.length > 0 && loudFailures(steps).length === 0;
}

/** Names the failed steps that were killed at their time limit, or nothing. */
function timedOutTail(failed: readonly DailyRunStep[]): string {
  const killed = failed.filter((s) => s.timed_out);
  return killed.length > 0 ? ` Timed out: ${killed.map((s) => s.label).join(", ")}.` : "";
}

export function formatRunStepLines(steps: readonly DailyRunStep[]): string[] {
  if (steps.length === 0) {
    return ["No step completed — the run ended before its first step finished (killed or crashed)."];
  }
  const failed = steps.filter((s) => !s.ok);
  const notices = runNoticeCount(steps);
  const noticeTail = notices > 0 ? ` ${notices} notice(s).` : "";
  const lines: string[] = [];
  lines.push(
    failed.length === 0
      ? `${steps.length} step(s), all ok.${noticeTail}`
      : `${failed.length} of ${steps.length} step(s) FAILED: ${failed.map((s) => s.label).join(", ")}.${timedOutTail(failed)}${noticeTail}`
  );
  for (const s of steps) {
    const secs = s.seconds != null && Number.isFinite(s.seconds) ? ` (${Math.round(s.seconds)}s)` : "";
    lines.push(`${s.ok ? "ok  " : "FAIL"}  ${s.label}${secs}`);
    for (const p of s.problems ?? []) lines.push(`        ${p}`);
    for (const n of s.notices ?? []) lines.push(`        notice: ${n}`);
  }
  return lines;
}

export function formatDailyRunBody(steps: readonly DailyRunStep[], lastSuccessAt: Date | null, nowYmd?: string): string {
  const lines = formatRunStepLines(steps);
  const stale = staleDailyRunDays(lastSuccessAt, nowYmd);
  if (stale == null) {
    lines.push("");
    lines.push("First recorded run.");
  } else if (stale > 1) {
    lines.push("");
    lines.push(`Last successful run was ${stale} day(s) ago — nightly runs were missed.`);
  }
  return lines.join("\n");
}

export type RecordDailyRunResult = {
  ok: boolean;
  message_id: number | null;
  kind: "log" | "notification";
  body: string;
};

/**
 * Record one run. A failure writes a `notification` under {@link NIGHTLY_RUN_CONDITION_KEY}, so the
 * app shows an unread badge until a clean run resolves it; a clean run writes a `log` alongside the
 * sync/import entries and resolves the key — a clean run with a notice is a keyless `notification`
 * under the clean title instead, and resolves the key too.
 */
export function recordDailyRun(
  steps: readonly DailyRunStep[],
  opts: {
    /** When the previous successful nightly was recorded (the body names the gap since). */
    lastSuccessAt: Date | null;
    dryRun?: boolean;
    nowYmd?: string;
    jobId?: number | null;
  }
): RecordDailyRunResult {
  const ok = runStepsSucceeded(steps);
  const dryRun = opts.dryRun ?? false;
  const body = formatDailyRunBody(steps, opts.lastSuccessAt, opts.nowYmd);
  const jobId = opts.jobId ?? null;
  // A run whose only failures are quiet ones is titled failed but is no outage: a keyless log (a
  // notification, keyless, only for a notice), and it resolves the key like a clean run.
  const quietOnly = !ok && runStepsLoudSucceeded(steps);
  const kind: "log" | "notification" = (ok || quietOnly) && runNoticeCount(steps) === 0 ? "log" : "notification";
  const message_id = ok
    ? insertAppMessage(kind, DAILY_POLL_MESSAGE_TITLE, body, { dryRun, jobId })
    : insertAppMessage(kind, DAILY_POLL_FAILED_TITLE, body, { dryRun, conditionKey: quietOnly ? null : NIGHTLY_RUN_CONDITION_KEY, jobId });
  if (ok || quietOnly) resolveAppMessages(NIGHTLY_RUN_CONDITION_KEY, dryRun);
  return { ok, message_id, kind, body };
}

export type RecordHourlyEmailRunResult = {
  ok: boolean;
  /** False for a quiet success — nothing fetched, nothing imported, nothing written, no notice. */
  recorded: boolean;
  message_id: number | null;
  kind: "log" | "notification" | null;
  body: string;
  /** The separate notification carrying the poll's notices, when its own row is a log. */
  notice_message_id: number | null;
};

/**
 * Whether a failed hourly poll badges (`notification`) or only logs. It badges when it starts an
 * outage (the previous poll succeeded, or there is none), when a step fails that was not failing in
 * the previous poll, or as the first failure of the Chile day. A persistent outage of the
 * same steps logs after that: the nightly, which runs the same e-mail steps, still raises the
 * macOS alert. (2026-11-27: a Santander login failure at 03:34 went unbadged because a Lider
 * failure at 01:35, already recovered, had used the day's one badge.)
 */
function hourlyFailureBadges(previous: PreviousRun | null, failedLabels: readonly string[], nowYmd: string): boolean {
  if (previous == null || previous.succeeded) return true;
  const before = new Set(previous.failedLabels);
  if (failedLabels.some((label) => !before.has(label))) return true;
  return chileYmd(previous.at) !== nowYmd;
}

/**
 * Record one hourly poll.
 *
 * Quiet successes are not recorded — 24 no-op rows a day is noise, and the runner's log
 * file keeps the trace. A run with activity records a `log`. Failures always record; which of them
 * badge (`notification`, under the key {@link HOURLY_RUN_CONDITION_KEY}) is `hourlyFailureBadges`,
 * from `previous` (the poll before this one, `latestRecordedIngestRun`); the others are keyless
 * `log`s. Every clean poll resolves the key. A quiet failure (`DailyRunStep.failure`) is listed and
 * titles the poll failed, but never badges, never counts among the failed labels `previous` and the
 * rule compare, and a poll whose only failures are quiet resolves the key like a clean one.
 *
 * The first success after a failed poll is recorded even when quiet, as a `log`, so the Activity
 * page shows the outage ended. A clean poll is never a notification.
 *
 * Notices never touch the poll's own row beyond listing them: its kind and title are what they
 * would be without them (a quiet success with a notice is recorded, as a `log`), and when that row
 * is a `log` the notices also get their own keyless `notification` under
 * `HOURLY_POLL_NOTICES_TITLE`.
 */
export function recordHourlyEmailRun(
  steps: readonly DailyRunStep[],
  opts: { activity: boolean; previous: PreviousRun | null; dryRun?: boolean; nowYmd?: string; jobId?: number | null }
): RecordHourlyEmailRunResult {
  const ok = runStepsSucceeded(steps);
  const dryRun = opts.dryRun ?? false;
  const body = formatRunStepLines(steps).join("\n");
  const noticed = runNoticeCount(steps) > 0;
  // A quiet failure (a step whose atom says so) is recorded in the body and the title but decides
  // nothing: a poll with no other failure ends the outage the key reports, whichever steps are quiet.
  if (runStepsLoudSucceeded(steps)) resolveAppMessages(HOURLY_RUN_CONDITION_KEY, dryRun);
  const endsOutage = ok && opts.previous != null && !opts.previous.succeeded;
  if (ok && !opts.activity && !endsOutage && !noticed) {
    return { ok, recorded: false, message_id: null, kind: null, body, notice_message_id: null };
  }
  const failedLabels = [...new Set(loudFailures(steps).map((s) => s.label))];
  const kind: "log" | "notification" =
    !ok && failedLabels.length > 0 && hourlyFailureBadges(opts.previous, failedLabels, opts.nowYmd ?? chileCalendarTodayYmd()) ? "notification" : "log";
  const jobId = opts.jobId ?? null;
  const message_id = ok
    ? insertAppMessage(kind, HOURLY_POLL_MESSAGE_TITLE, body, { dryRun, jobId })
    : insertAppMessage(kind, HOURLY_POLL_FAILED_TITLE, body, {
        dryRun,
        // Only a notification is a condition (a log is never resolved): an unbadged failure is keyless.
        conditionKey: kind === "notification" ? HOURLY_RUN_CONDITION_KEY : null,
        jobId,
      });
  const notice_message_id =
    noticed && kind === "log" ? insertAppMessage("notification", HOURLY_POLL_NOTICES_TITLE, noticeBody(steps), { dryRun, jobId }) : null;
  return { ok, recorded: true, message_id, kind, body, notice_message_id };
}

/** The notices of a poll, by step, for their own notification. */
function noticeBody(steps: readonly DailyRunStep[]): string {
  const lines = [`${runNoticeCount(steps)} notice(s) from the hourly poll.`];
  for (const s of steps) {
    if (!s.notices?.length) continue;
    lines.push(s.label);
    for (const n of s.notices) lines.push(`        ${n}`);
  }
  return lines.join("\n");
}
