/**
 * Outcome log for the unattended daily poll (the ingest service's runner, reported through
 * `completeIngestRun`).
 *
 * The run is deliberately fail-soft — one bank being down must not stop the others — which is
 * exactly what makes a silent failure possible: the log file grows, nothing surfaces, and a
 * broken fetch can go unnoticed for weeks while the app looks healthy. So every run records an
 * `app_messages` row: a failed run is a `notification` (unread badge in the app) under the
 * condition key {@link NIGHTLY_RUN_CONDITION_KEY}, open until a later clean run resolves it; a
 * clean run is a `log` that resolves the key. **A run's report never asks for attention by itself**: a
 * notice of a step (a file the inbox organizer held) gets its own keyless `notification` once, when no
 * recent run said it ({@link newRunNotices}), and only the failure's own notification carries one
 * instead. A notice never makes a step failed, so it is no outage, names no failed step and changes
 * no title.
 *
 * It also reports the gap since the last successful run, which catches the failure mode a
 * per-run status cannot: a run that never happened at all (Mac asleep or off at the daily slot, agent
 * unloaded). `staleDailyRunDays` is the read side of that for any surface that wants to show it.
 *
 * The messages are for people: nothing reads state back from them. What a message decides from
 * earlier runs (the last successful nightly, the previous hourly poll) the caller reads from the
 * runs themselves (`ingest_runs`, `ingestRuns.ts`) and passes in.
 */
import { daysBetweenIso } from "nw-tracker-contracts/formats/dates";
import type { IngestKeyedNotices, IngestRunStepFailure, IngestRunUnit, IngestStepFailureClass } from "nw-tracker-contracts";
import { insertAppMessage, resolveAppMessages } from "./appMessages.js";
import { chileCalendarTodayYmd, chileWallClockAt } from "./chileDate.js";

export const DAILY_POLL_MESSAGE_TITLE = "Sources poll (full)";
export const DAILY_POLL_FAILED_TITLE = "Sources poll (full) failed";
/** The condition a failed nightly run's notification reports; a clean nightly run resolves it. */
export const NIGHTLY_RUN_CONDITION_KEY = "ingest:nightly";
/** The new notices of a run whose own row is a log, as their own notification. */
export const DAILY_POLL_NOTICES_TITLE = "Sources poll (full) notices";

// The hourly poll records under its own titles, so a person can tell the two runs apart.
export const HOURLY_POLL_MESSAGE_TITLE = "Sources poll";
export const HOURLY_POLL_FAILED_TITLE = "Sources poll failed";
/** The condition a failed hourly poll reports; a clean poll resolves it. */
export const HOURLY_RUN_CONDITION_KEY = "ingest:hourly";
/** The notices of an hourly poll whose own row is a log, as their own notification. */
export const HOURLY_POLL_NOTICES_TITLE = "Sources poll notices";

// The mail poll records like the hourly poll, under its own titles and key.
export const MAIL_POLL_MESSAGE_TITLE = "Mail poll";
export const MAIL_POLL_FAILED_TITLE = "Mail poll failed";
/** The condition a failed mail poll reports; a clean mail poll resolves it. */
export const MAIL_RUN_CONDITION_KEY = "ingest:mail";
export const MAIL_POLL_NOTICES_TITLE = "Mail poll notices";

/** What the hourly and the mail poll record under (`recordHourlyEmailRun`). */
const FREQUENT_POLL_RECORDING = {
  hourly: { message: HOURLY_POLL_MESSAGE_TITLE, failed: HOURLY_POLL_FAILED_TITLE, key: HOURLY_RUN_CONDITION_KEY, notices: HOURLY_POLL_NOTICES_TITLE, name: "hourly" },
  mail: { message: MAIL_POLL_MESSAGE_TITLE, failed: MAIL_POLL_FAILED_TITLE, key: MAIL_RUN_CONDITION_KEY, notices: MAIL_POLL_NOTICES_TITLE, name: "mail" },
} as const;

export type DailyRunStep = {
  label: string;
  ok: boolean;
  /** Seconds the step took, when the runner measured it. */
  seconds?: number | null;
  /** Why the step failed, as the step reported it (listed under the step in the message). */
  problems?: string[];
  /** What the user should see although nothing failed (listed under the step, notified once). */
  notices?: string[];
  /** What the report keeps and asks nobody to look at (`ingestRunStepSchema.logged`). */
  logged?: string[];
  /** The runner killed the step at its time limit (also `ok: false`). */
  timed_out?: boolean;
  /**
   * Why a failed step's failure is not loud (`INGEST_RUN_STEP_FAILURES` in the contracts): `log`,
   * its atom declares it quiet (`ingest/src/runner/atoms.ts`); `latched`, the bank's login is
   * latched off, which `bank-login:<bank>` reports (`ingestRunConditions.ts`). Either is recorded
   * and listed, and decides nothing else (no badge, no outage, no unit key); it is still no pass of
   * its label. Only on a failed step.
   */
  failure?: IngestRunStepFailure;
  /**
   * What the failure is, as its source classified it (`IngestStepFailureClass` in the contracts):
   * read by the triage's `ingest-unit:` rules only (`conditionTriage/families/ingestUnit.ts`); it
   * decides nothing in the run's recording. Only on a failed step; absent when unclassified.
   */
  failure_class?: IngestStepFailureClass;
  /** The unit of the run's shape it ran in (`ingest_runs.units_json`); absent before the run shape. */
  unit?: string;
  /** What the step staged or wrote, when it counted; absent when it reports no count. */
  found?: number;
  /** An import that found nothing staged, and why (`found` is 0). */
  nothing?: string;
  /** A mail step making its first read of an inbox: the months of history read so far, of all. */
  first_read?: { done: number; total: number };
  /**
   * The keyed notices the step judged (`ingestNotices.ts` in the contracts): each is its own
   * condition (`ingestRunConditions.ts`), listed under the step but never counted as the run's notice.
   */
  keyed_notices?: IngestKeyedNotices;
};

/**
 * What the run's failures are made of, from its units (`ingest_runs.units_json`): the failures a
 * unit key reports (`ingest-unit:<poll>:<unit>`, `ingestRunConditions.ts`) and the rest, which the
 * run's own key (`ingest:<poll>`) reports — a loud failed step that names no unit of the poll (the
 * runner crashed, a run lost or reported with no step), a unit that threw and the units not started
 * because one they wait for threw. Null for a run without units (a feeder before the run shape):
 * every failure is the run's, as before.
 */
export type RunFailureShape = {
  /** Each unit with a loud failed step, in declared order, and those steps. */
  unitFailures: { unit: string; label: string; steps: DailyRunStep[] }[];
  /** Loud failed steps that name no unit of the poll. */
  unkeyed: DailyRunStep[];
  /** Units that threw (a bug: the runner crashed), by label. */
  threw: string[];
  /** Units that did not start because a unit they wait for threw, by label. */
  notStarted: string[];
};

/**
 * Whether the run's failures are all units' and there is at least one: nothing is left for the
 * run's own key. A run with no failure at all is judged by its steps, never by this.
 */
function everyFailureKeyed(shape: RunFailureShape | null): boolean {
  return (
    shape != null &&
    shape.unitFailures.length > 0 &&
    shape.unkeyed.length === 0 &&
    shape.threw.length === 0 &&
    shape.notStarted.length === 0
  );
}

/**
 * The run's failures by unit (see {@link RunFailureShape}). `units` is the run's declared units with
 * their outcomes; `table` the poll's unit table (`DAILY_POLL_UNITS` / `HOURLY_POLL_UNITS`): a step
 * naming a unit outside it is no unit's failure.
 */
export function runFailureShape(
  steps: readonly DailyRunStep[],
  units: readonly Pick<IngestRunUnit, "id" | "label" | "outcome">[] | null,
  table: Readonly<Record<string, { label: string }>>
): RunFailureShape | null {
  if (units == null) return null;
  const declared = new Set(units.map((u) => u.id));
  const byUnit = new Map<string, DailyRunStep[]>();
  const unkeyed: DailyRunStep[] = [];
  for (const s of loudFailures(steps)) {
    if (s.unit !== undefined && declared.has(s.unit) && Object.hasOwn(table, s.unit)) byUnit.set(s.unit, [...(byUnit.get(s.unit) ?? []), s]);
    else unkeyed.push(s);
  }
  return {
    unitFailures: units.filter((u) => byUnit.has(u.id)).map((u) => ({ unit: u.id, label: u.label, steps: byUnit.get(u.id)! })),
    unkeyed,
    threw: units.filter((u) => u.outcome === "threw").map((u) => u.label),
    notStarted: units.filter((u) => u.outcome === "not_started").map((u) => u.label),
  };
}

/** The lines naming the units that threw and the ones that did not start because of it. */
function unitOutcomeLines(shape: RunFailureShape | null): string[] {
  if (shape == null || (shape.threw.length === 0 && shape.notStarted.length === 0)) return [];
  const lines = [""];
  if (shape.threw.length > 0) lines.push(`Unit(s) that threw: ${shape.threw.join(", ")}.`);
  if (shape.notStarted.length > 0) lines.push(`Not started, because a unit they wait for threw: ${shape.notStarted.join(", ")}.`);
  return lines;
}

/** The steps with only the notices no recent run said (`seen`): what one run repeats from another is not news. */
function newRunNotices(steps: readonly DailyRunStep[], seen: ReadonlySet<string>): { label: string; notices: string[] }[] {
  return steps.map((s) => ({ label: s.label, notices: (s.notices ?? []).filter((n) => !seen.has(n)) })).filter((s) => s.notices.length > 0);
}

/** How many notices the steps carry. */
function runNoticeCount(steps: readonly DailyRunStep[]): number {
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
 * The Chile day of an instant. Never the UTC day: 22:30 Chile is 01:30–02:30 the NEXT day in UTC,
 * so last night's run would read as today's.
 */
function chileYmd(at: Date): string {
  return chileWallClockAt(at).ymd;
}

/**
 * Whole Chile days since the last SUCCESSFUL run (`lastSuccessAt`). Null when none was ever
 * recorded (nothing to be stale against yet). A value above 1 means at least one nightly run did
 * not complete.
 */
export function staleDailyRunDays(lastSuccessAt: Date | null, nowYmd = chileCalendarTodayYmd()): number | null {
  if (!lastSuccessAt) return null;
  return daysBetweenIso(chileYmd(lastSuccessAt), nowYmd);
}

/**
 * A run that completed no step is a failure, never «0 step(s), all ok»: a run killed
 * during its first step (2026-09-08: the scraper's Chrome closed by hand mid-fetch) is reported
 * with an empty list.
 */
export function runStepsSucceeded(steps: readonly DailyRunStep[]): boolean {
  return steps.length > 0 && steps.every((s) => s.ok);
}

/** A failed step that counts: failed, and not marked quiet or latched (`DailyRunStep.failure`). */
export function isLoudFailure(step: DailyRunStep): boolean {
  return !step.ok && step.failure === undefined;
}

/** The failed steps that count: every failure but the quiet and latched ones. */
function loudFailures(steps: readonly DailyRunStep[]): DailyRunStep[] {
  return steps.filter(isLoudFailure);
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
    const latched = !s.ok && s.failure === "latched" ? " — login latched" : "";
    lines.push(`${s.ok ? "ok  " : "FAIL"}  ${s.label}${secs}${latched}`);
    for (const p of s.problems ?? []) lines.push(`        ${p}`);
    for (const n of s.notices ?? []) lines.push(`        notice: ${n}`);
    for (const n of s.logged ?? []) lines.push(`        logged: ${n}`);
    for (const n of s.keyed_notices?.notices ?? []) lines.push(`        notice (${n.key}): ${n.text}`);
  }
  return lines;
}

export function formatDailyRunBody(steps: readonly DailyRunStep[], lastSuccessAt: Date | null, nowYmd?: string, shape: RunFailureShape | null = null): string {
  const lines = [...formatRunStepLines(steps), ...unitOutcomeLines(shape)];
  const stale = staleDailyRunDays(lastSuccessAt, nowYmd);
  if (stale == null) {
    lines.push("");
    lines.push("First recorded run.");
  } else if (stale > 1) {
    lines.push("");
    lines.push(`Last successful run was ${stale} day(s) ago — full sources polls were missed.`);
  }
  return lines.join("\n");
}

export type RecordDailyRunResult = {
  ok: boolean;
  message_id: number | null;
  kind: "log" | "notification";
  body: string;
  /** The separate notification of the run's new notices, when its own row is a log. */
  notice_message_id: number | null;
};

/**
 * Record one run. A failure the run's own key reports writes a `notification` under
 * {@link NIGHTLY_RUN_CONDITION_KEY}, so the app shows an unread badge until a run without one
 * resolves it; a clean run writes a `log` alongside the sync/import entries and resolves the key. A run whose every failure is a unit's (`shape`, {@link RunFailureShape}) is titled
 * failed but its message is a keyless `log`, since each
 * failed unit raises its own key (`ingestRunConditions.ts`): one failure, one notification. It
 * resolves the run's key: nothing the key reports (a crash, a lost run, a unit not started) happened.
 */
export function recordDailyRun(
  steps: readonly DailyRunStep[],
  opts: {
    /** When the previous successful nightly was recorded (the body names the gap since). */
    lastSuccessAt: Date | null;
    dryRun?: boolean;
    nowYmd?: string;
    jobId?: number | null;
    /** The run's failures by unit; null (or left out) for a run without units: every failure is the run's. */
    shape?: RunFailureShape | null;
    /** The notices recent runs said already (`recentRunNotices`): not notified again. */
    seenNotices?: ReadonlySet<string>;
  }
): RecordDailyRunResult {
  const ok = runStepsSucceeded(steps);
  const dryRun = opts.dryRun ?? false;
  const shape = opts.shape ?? null;
  const body = formatDailyRunBody(steps, opts.lastSuccessAt, opts.nowYmd, shape);
  const jobId = opts.jobId ?? null;
  // A run whose only failures are quiet ones is titled failed but is no outage: a keyless log, and
  // it resolves the key like a clean run. A run whose
  // failures are all units' is the same for the run's key: the units' keys report them.
  const runKeyClear = runStepsLoudSucceeded(steps) || everyFailureKeyed(shape);
  const kind: "log" | "notification" = runKeyClear ? "log" : "notification";
  const message_id = ok
    ? insertAppMessage(kind, DAILY_POLL_MESSAGE_TITLE, body, { dryRun, jobId })
    : insertAppMessage(kind, DAILY_POLL_FAILED_TITLE, body, { dryRun, conditionKey: runKeyClear ? null : NIGHTLY_RUN_CONDITION_KEY, jobId });
  if (runKeyClear) resolveAppMessages(NIGHTLY_RUN_CONDITION_KEY, dryRun);
  const notice_message_id = kind === "log" ? notifyNewNotices(steps, opts.seenNotices, DAILY_POLL_NOTICES_TITLE, "full sources", { dryRun, jobId }) : null;
  return { ok, message_id, kind, body, notice_message_id };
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
export function hourlyFailureBadges(previous: PreviousRun | null, failedLabels: readonly string[], nowYmd: string): boolean {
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
 * would be without them (a quiet success with a notice or a logged line is recorded, as a `log`),
 * and when that row is a `log` the new notices also get their own keyless `notification` under
 * `HOURLY_POLL_NOTICES_TITLE`.
 */
export function recordHourlyEmailRun(
  steps: readonly DailyRunStep[],
  opts: {
    activity: boolean;
    previous: PreviousRun | null;
    dryRun?: boolean;
    nowYmd?: string;
    jobId?: number | null;
    /** The run's failures by unit (see `recordDailyRun`): a poll whose every failure is a unit's never badges itself. */
    shape?: RunFailureShape | null;
    /** Which of the two frequent polls this is (default hourly): its titles and condition key. */
    poll?: "hourly" | "mail";
    /** See `recordDailyRun`. */
    seenNotices?: ReadonlySet<string>;
  }
): RecordHourlyEmailRunResult {
  const rec = FREQUENT_POLL_RECORDING[opts.poll ?? "hourly"];
  const ok = runStepsSucceeded(steps);
  const dryRun = opts.dryRun ?? false;
  const shape = opts.shape ?? null;
  const body = [...formatRunStepLines(steps), ...unitOutcomeLines(shape)].join("\n");
  const seen = opts.seenNotices ?? new Set<string>();
  const noticed = newRunNotices(steps, seen).length > 0 || steps.some((s) => (s.logged ?? []).length > 0);
  // A quiet failure (a step whose atom says so) is recorded in the body and the title but decides
  // nothing: a poll with no other failure ends the outage the key reports, whichever steps are quiet.
  // Failures that are all units' end it too: each unit's key reports its own.
  const keyedOnly = everyFailureKeyed(shape);
  if (runStepsLoudSucceeded(steps) || keyedOnly) resolveAppMessages(rec.key, dryRun);
  const endsOutage = ok && opts.previous != null && !opts.previous.succeeded;
  if (ok && !opts.activity && !endsOutage && !noticed) {
    return { ok, recorded: false, message_id: null, kind: null, body, notice_message_id: null };
  }
  const failedLabels = [...new Set(loudFailures(steps).map((s) => s.label))];
  const kind: "log" | "notification" =
    !ok && !keyedOnly && failedLabels.length > 0 && hourlyFailureBadges(opts.previous, failedLabels, opts.nowYmd ?? chileCalendarTodayYmd())
      ? "notification"
      : "log";
  const jobId = opts.jobId ?? null;
  const message_id = ok
    ? insertAppMessage(kind, rec.message, body, { dryRun, jobId })
    : insertAppMessage(kind, rec.failed, body, {
        dryRun,
        // Only a notification is a condition (a log is never resolved): an unbadged failure is keyless.
        conditionKey: kind === "notification" ? rec.key : null,
        jobId,
      });
  const notice_message_id = kind === "log" ? notifyNewNotices(steps, seen, rec.notices, rec.name, { dryRun, jobId }) : null;
  return { ok, recorded: true, message_id, kind, body, notice_message_id };
}

/** The notices no recent run said, by step, as one notification of their own; null when there is none. */
function notifyNewNotices(
  steps: readonly DailyRunStep[],
  seen: ReadonlySet<string> | undefined,
  title: string,
  poll: string,
  opts: { dryRun: boolean; jobId: number | null }
): number | null {
  const fresh = newRunNotices(steps, seen ?? new Set());
  if (fresh.length === 0) return null;
  const count = fresh.reduce((n, s) => n + s.notices.length, 0);
  const lines = [`${count} notice(s) from the ${poll} poll.`, ...fresh.flatMap((s) => [s.label, ...s.notices.map((n) => `        ${n}`)])];
  return insertAppMessage("notification", title, lines.join("\n"), opts);
}
