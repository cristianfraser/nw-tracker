import {
  FINTUAL_GOALS_UNIT,
  ingestRunPlannedUnitSchema,
  ingestRunUnitSchema,
  ingestRunProgressSchema,
  ingestRunProgressShapeProblem,
  liderStateSchema,
  santanderStateSchema,
  type IngestHandRunReport,
  type IngestRunCompletion,
  type IngestPollKind,
  type IngestRunKind,
  type IngestRunProgress,
  type IngestRunRequest,
  type IngestRunShape,
  type LiderState,
  type SantanderState,
} from "nw-tracker-contracts";
import { parseJsonWith } from "nw-tracker-contracts/formats/json";
import { insertAppMessage } from "./appMessages.js";
import {
  formatRunStepLines,
  isLoudFailure,
  recordDailyRun,
  recordHourlyEmailRun,
  runFailureShape,
  runStepsLoudSucceeded,
  type DailyRunStep,
  type PreviousRun,
  type RunFailureShape,
} from "./dailyRunLog.js";
import { POLL_NAMES, pollUnitTable, raiseIngestUnitFailures, resolveCoveredIngestUnits, resolveSwitchedOffIngestUnits, settleBankLogins, settleKeyedNotices } from "./ingestRunConditions.js";
import { settleFintualGoalsRead } from "./fintualGoalsRead.js";
import { storeReportedSourceSwitches } from "./sourceSwitches.js";
import { db } from "./db.js";
import { applyDefaultColors } from "./defaultColors.js";
import { completeJob, jobById, jobPayload } from "./jobQueue.js";

/**
 * The `ingest_runs` table (migration 200): the scheduler's memory of each slot. Instants are
 * stored as ISO UTC strings (`toISOString()`), so they compare as text.
 */

export type IngestRunStatus = "requested" | "done" | "failed" | "lost" | "skipped" | "not_started";

export type IngestRunRow = {
  id: number;
  kind: IngestRunKind;
  /** A `unit` run: the poll and the unit it ran (migration 416); null on a poll run. */
  poll: IngestPollKind | null;
  unit: string | null;
  slot_at: string;
  status: IngestRunStatus;
  reason: string;
  requested_at: string | null;
  started_at: string | null;
  finished_at: string | null;
  exit_code: number | null;
  failed_steps: number | null;
  steps_json: string | null;
  /** The run's units as the feeder declared them (migration 412); null before the run shape. */
  units_json: string | null;
  /** The units the poll declared, sent when the run started (migration 413); null when none was sent. */
  planned_units_json: string | null;
  /** The feeder's latest progress snapshot while the run is in flight (migration 414); null until one is sent, and once the run is reported or lost. */
  progress_json: string | null;
  error: string | null;
  santander_request: "balance-poll" | "catch-up" | "payday" | null;
  santander_request_reason: string | null;
  santander_outcome: "ok" | "failed" | "vetoed" | null;
  santander_note: string | null;
  santander_state_json: string | null;
  activity: number | null;
  dry_run: number | null;
  /** The queue job that ran it (docs/job-queue-plan.md); null for runs from before the queue. */
  job_id: number | null;
  /** The run asked for a read of the mortgage lender's portal (migration 308). */
  metlife_request: "quote" | "posted" | null;
  metlife_request_reason: string | null;
  /** The hourly poll asked for a Lider BCI read (migration 327); null on the nightly, which always reads it. */
  lider_request: "poll" | null;
  lider_request_reason: string | null;
  lider_outcome: "ok" | "failed" | "turnstile" | "vetoed" | null;
  lider_note: string | null;
  lider_state_json: string | null;
  /**
   * When the run's outcome was recorded as a run (migration 392): the report of a non-dry run
   * received, or the run written off as lost. Null for a dry run, a skipped slot, one not reported yet.
   */
  recorded_at: string | null;
};

function parseInstant(value: string | null | undefined): Date | null {
  if (!value) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Latest slot a queue job of `kind` was enqueued for (any status: a queued job waits, a cancelled one was meant to skip). */
export function lastJobSlot(kind: IngestPollKind): Date | null {
  const row = db
    .prepare(`SELECT MAX(json_extract(payload_json, '$.slot')) AS s FROM jobs WHERE kind = ?`)
    .get(`ingest.${kind}`) as { s: string | null };
  return parseInstant(row.s);
}

/** Latest slot a row answers: any status for the hourly poll, anything that started for the nightly. */
export function lastAnsweredSlot(kind: IngestPollKind): Date | null {
  const row = db
    .prepare(
      kind === "nightly"
        ? `SELECT MAX(slot_at) AS s FROM ingest_runs WHERE kind = 'nightly' AND status <> 'not_started'`
        : `SELECT MAX(slot_at) AS s FROM ingest_runs WHERE kind = ?`
    )
    .get(...(kind === "nightly" ? [] : [kind])) as { s: string | null };
  return parseInstant(row.s);
}

export function inFlightIngestRun(): IngestRunRow | null {
  return (
    (db.prepare(`SELECT * FROM ingest_runs WHERE status = 'requested' ORDER BY requested_at DESC LIMIT 1`).get() as
      | IngestRunRow
      | undefined) ?? null
  );
}

/**
 * The ingest run of queue job `jobId`'s slot, as requested (a retry of a slot that never started —
 * the service busy or silent — reuses its row, so the service sees the same run id again).
 */
export function markIngestRunRequested(
  kind: IngestRunKind,
  slot: Date,
  reason: string,
  now: Date,
  santanderFetch: IngestRunRequest["santander_fetch"],
  jobId: number,
  metlifeRead: IngestRunRequest["metlife_read"] = null,
  liderFetch: IngestRunRequest["lider_fetch"] = null,
  /** A `unit` run's poll and unit; null on a poll run. */
  unit: { poll: IngestPollKind; unit: string } | null = null
): number {
  const row = db
    .prepare(
      `INSERT INTO ingest_runs (kind, poll, unit, slot_at, status, reason, requested_at, santander_request, santander_request_reason, job_id,
                                metlife_request, metlife_request_reason, lider_request, lider_request_reason)
       VALUES (?, ?, ?, ?, 'requested', ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (kind, slot_at) DO UPDATE SET status = 'requested', reason = excluded.reason,
         requested_at = excluded.requested_at, error = NULL, santander_request = excluded.santander_request,
         santander_request_reason = excluded.santander_request_reason, job_id = excluded.job_id,
         metlife_request = excluded.metlife_request, metlife_request_reason = excluded.metlife_request_reason,
         lider_request = excluded.lider_request, lider_request_reason = excluded.lider_request_reason
       RETURNING id`
    )
    .get(
      kind,
      unit?.poll ?? null,
      unit?.unit ?? null,
      slot.toISOString(),
      reason,
      now.toISOString(),
      santanderFetch?.mode ?? null,
      santanderFetch?.reason ?? null,
      jobId,
      metlifeRead?.mode ?? null,
      metlifeRead?.reason ?? null,
      liderFetch ? "poll" : null,
      liderFetch?.reason ?? null
    ) as {
    id: number;
  };
  return row.id;
}

/** When the latest run that asked for a mortgage-lender read was requested (one the service took or may take), or null. */
export function lastMetlifeReadRequestedAt(): Date | null {
  const row = db
    .prepare(`SELECT MAX(requested_at) AS t FROM ingest_runs WHERE metlife_request IS NOT NULL AND status <> 'not_started'`)
    .get() as { t: string | null };
  return parseInstant(row.t);
}

/**
 * Queue job `jobId` was written off as lost (its worker stopped heartbeating): its run is lost too,
 * recorded as a failed run like any other. Returns the run, or null when the job had none in flight.
 */
export function markIngestRunLostForJob(jobId: number, error: string, now: Date): IngestRunRow | null {
  const row = db.prepare(`SELECT * FROM ingest_runs WHERE job_id = ? AND status = 'requested'`).get(jobId) as IngestRunRow | undefined;
  if (!row) return null;
  db.prepare(`UPDATE ingest_runs SET status = 'lost', error = ?, recorded_at = ?, progress_json = NULL WHERE id = ?`).run(error, now.toISOString(), row.id);
  const lost = ingestRunById(row.id)!;
  recordIngestRunMessage(lost);
  return lost;
}

/** The feeder's bank facts from the latest run that reported them. */
export function latestSantanderState(): SantanderState | null {
  const row = db
    .prepare(
      `SELECT santander_state_json AS j FROM ingest_runs
       WHERE santander_state_json IS NOT NULL ORDER BY finished_at DESC, id DESC LIMIT 1`
    )
    .get() as { j: string } | undefined;
  return row ? parseJsonWith(santanderStateSchema, row.j, "stored Santander state") : null;
}

/** The feeder's Lider BCI facts from the latest run that reported them. */
export function latestLiderState(): LiderState | null {
  const row = db
    .prepare(
      `SELECT lider_state_json AS j FROM ingest_runs
       WHERE lider_state_json IS NOT NULL ORDER BY finished_at DESC, id DESC LIMIT 1`
    )
    .get() as { j: string } | undefined;
  return row ? parseJsonWith(liderStateSchema, row.j, "stored Lider state") : null;
}

/**
 * The steps a recorded run's message lists: the runner's, else the one failure that stands for a
 * run without them (written off as lost, or reported with none). A run that failed with every step
 * ok (the runner exited non-zero after its last step) gets one failure saying so: a failed run
 * never reads as a clean one, so it resolves no open failure.
 */
export function ingestRunReportSteps(row: IngestRunRow): DailyRunStep[] {
  if (row.steps_json != null) {
    // json-ok: steps_json is the run report's steps, stored by completeIngestRun below
    const steps = JSON.parse(row.steps_json) as DailyRunStep[];
    if (row.status === "failed" && steps.every((s) => s.ok)) {
      return [...steps, { label: `runner exited ${row.exit_code} with no failed step`, ok: false, seconds: null }];
    }
    return steps;
  }
  if (row.status === "lost") return [{ label: `${row.kind} run — ${row.error}`, ok: false, seconds: null }];
  return [{ label: `runner reported no steps (exit ${row.exit_code})`, ok: false, seconds: null }];
}

function asPreviousRun(row: IngestRunRow): PreviousRun {
  const steps = ingestRunReportSteps(row);
  return {
    at: new Date(row.recorded_at!),
    // A quiet or latched failure (`DailyRunStep.failure`) starts no outage and is no failure to compare with.
    succeeded: runStepsLoudSucceeded(steps),
    failedLabels: [...new Set(steps.filter(isLoudFailure).map((s) => s.label))],
  };
}

/**
 * The latest run of `kind` whose outcome was recorded (`recorded_at`), newest first: what the daily
 * repeat skip, the gap since the last successful nightly and the hourly poll's badge rule read.
 * `succeededOnly` skips the failed ones; `reportedOnly` skips runs written off as lost (they ran
 * nothing to its end, so they cover no slot); `excludingRunId` leaves out the run being recorded.
 */
export function latestRecordedIngestRun(
  kind: IngestPollKind,
  opts: { succeededOnly?: boolean; reportedOnly?: boolean; excludingRunId?: number } = {}
): PreviousRun | null {
  const rows = db
    .prepare(
      `SELECT * FROM ingest_runs WHERE kind = ? AND recorded_at IS NOT NULL AND id <> ?
         ${opts.reportedOnly ? "AND status <> 'lost'" : ""}
       ORDER BY recorded_at DESC, id DESC`
    )
    .iterate(kind, opts.excludingRunId ?? -1) as IterableIterator<IngestRunRow>;
  for (const row of rows) {
    const run = asPreviousRun(row);
    if (!opts.succeededOnly || run.succeeded) return run;
  }
  return null;
}

/** How long a notice a run said is not news when another run says it. */
const NOTICE_REPEAT_DAYS = 2;

/** The notices the runs recorded in the days before `run` said, whichever poll they were of: the polls share steps. */
function recentRunNotices(run: Pick<IngestRunRow, "id" | "recorded_at">): Set<string> {
  return new Set(
    db
      .prepare(
        `SELECT DISTINCT n.value FROM ingest_runs r, json_each(r.steps_json) s, json_each(s.value, '$.notices') n
         WHERE r.id <> ? AND datetime(r.recorded_at) BETWEEN datetime(?, ?) AND datetime(?) AND r.steps_json IS NOT NULL AND (r.dry_run IS NULL OR r.dry_run = 0)`
      )
      .pluck()
      .all(run.id, run.recorded_at ?? "now", `-${NOTICE_REPEAT_DAYS} days`, run.recorded_at ?? "now") as string[]
  );
}

/**
 * The run's app message, attached to the run's queue job (null for a run from before the queue),
 * deciding from the runs recorded before it. `nowYmd` is the Chile day it is recorded on (the
 * demo generator writes past runs).
 */
export function recordIngestRunMessage(row: IngestRunRow, opts: { nowYmd?: string } = {}): void {
  const steps = ingestRunReportSteps(row);
  settleKeyedNotices(steps, { jobId: row.job_id });
  const goalsRunFailed = row.kind === "unit" && row.unit === FINTUAL_GOALS_UNIT && row.status !== "done";
  settleFintualGoalsRead(steps, goalsRunFailed ? steps.filter((s) => !s.ok).map((s) => s.label).join("; ") : null, new Date(row.recorded_at!));
  const seenNotices = recentRunNotices(row);
  switch (row.kind) {
    case "nightly": {
      const lastSuccessAt = latestRecordedIngestRun("nightly", { succeededOnly: true, excludingRunId: row.id })?.at ?? null;
      const shape = ingestRunFailureShape(row, steps);
      recordDailyRun(steps, { lastSuccessAt, nowYmd: opts.nowYmd, jobId: row.job_id, shape, seenNotices });
      settleIngestUnits("nightly", shape, { jobId: row.job_id, nowYmd: opts.nowYmd });
      return;
    }
    case "hourly":
    case "mail": {
      const previous = latestRecordedIngestRun(row.kind, { excludingRunId: row.id });
      const shape = ingestRunFailureShape(row, steps);
      recordHourlyEmailRun(steps, { activity: row.activity === 1, previous, nowYmd: opts.nowYmd, jobId: row.job_id, shape, poll: row.kind, seenNotices });
      settleIngestUnits(row.kind, shape, { jobId: row.job_id, nowYmd: opts.nowYmd, previous });
      return;
    }
    case "unit":
      recordUnitRunMessage(row, steps);
      return;
  }
}

/**
 * The run's failures by unit, from its stored units (`runFailureShape`); null for a run without
 * units (a feeder before the run shape, a run written off as lost): every failure is the run's.
 */
function ingestRunFailureShape(row: IngestRunRow, steps: readonly DailyRunStep[]): RunFailureShape | null {
  if (row.kind === "unit") throw new Error(`ingest run ${row.id}: a unit run has no poll failure shape`);
  const units = row.units_json == null ? null : parseJsonWith(ingestRunUnitSchema.array(), row.units_json, `ingest run ${row.id} units`);
  return runFailureShape(steps, units, pollUnitTable(row.kind));
}

/** Raise the failed units' keys, then end those of any poll whose failed steps passed since (`ingestRunConditions.ts`). */
function settleIngestUnits(
  poll: IngestPollKind,
  shape: RunFailureShape | null,
  opts: { jobId: number | null; nowYmd?: string; previous?: PreviousRun | null }
): void {
  if (shape != null) raiseIngestUnitFailures(poll, shape, opts);
  resolveCoveredIngestUnits();
}

/**
 * Keep a run's planned shape, sent by the feeder once its poll declared its units: only while the
 * run waits for its report (a resend, or a retried dispatch's, replaces it, and drops the progress
 * of the shape it replaces: a new attempt counts its snapshots from the start). Null when the run is
 * not waiting, for the route to refuse.
 */
export function recordIngestRunShape(id: number, shape: IngestRunShape): IngestRunRow | null {
  const changed = db
    .prepare(`UPDATE ingest_runs SET planned_units_json = ?, progress_json = NULL WHERE id = ? AND status IN ('requested', 'not_started')`)
    .run(JSON.stringify(shape.units), id).changes;
  return changed === 1 ? ingestRunById(id) : null;
}

export type IngestRunProgressResult = "recorded" | "stale" | "not_waiting" | "shape_missing" | { misfit: string };

/**
 * Keep the run's latest progress snapshot: only while the run waits for its report and has its
 * shape, only if it fits that shape, and only if its `seq` is above the stored one (a late retry
 * of an older snapshot is harmless: `stale`).
 */
export function recordIngestRunProgress(id: number, progress: IngestRunProgress): IngestRunProgressResult {
  return db.transaction((): IngestRunProgressResult => {
    const row = db
      .prepare(`SELECT status, planned_units_json, progress_json FROM ingest_runs WHERE id = ?`)
      .get(id) as Pick<IngestRunRow, "status" | "planned_units_json" | "progress_json"> | undefined;
    if (!row || (row.status !== "requested" && row.status !== "not_started")) return "not_waiting";
    if (row.planned_units_json == null) return "shape_missing";
    const planned = parseJsonWith(ingestRunPlannedUnitSchema.array(), row.planned_units_json, `ingest run ${id} planned units`);
    const misfit = ingestRunProgressShapeProblem(progress, planned);
    if (misfit) return { misfit };
    if (row.progress_json != null && parseJsonWith(ingestRunProgressSchema, row.progress_json, `ingest run ${id} progress`).seq >= progress.seq) return "stale";
    db.prepare(`UPDATE ingest_runs SET progress_json = ? WHERE id = ?`).run(JSON.stringify(progress), id);
    return "recorded";
  })();
}

export function markIngestRunNotStarted(id: number, error: string): void {
  db.prepare(`UPDATE ingest_runs SET status = 'not_started', error = ? WHERE id = ?`).run(error, id);
}

export function markIngestRunSkipped(kind: IngestPollKind, slot: Date, reason: string, jobId: number | null = null): void {
  db.prepare(
    `INSERT INTO ingest_runs (kind, slot_at, status, reason, job_id) VALUES (?, ?, 'skipped', ?, ?)
     ON CONFLICT (kind, slot_at) DO UPDATE SET status = 'skipped', reason = excluded.reason, job_id = excluded.job_id
     WHERE ingest_runs.status IN ('skipped', 'not_started')`
  ).run(kind, slot.toISOString(), reason, jobId);
}

export function ingestRunById(id: number): IngestRunRow | null {
  return (db.prepare(`SELECT * FROM ingest_runs WHERE id = ?`).get(id) as IngestRunRow | undefined) ?? null;
}

/**
 * Record the feeder's report, and the run's app message from it (a dry run records none). Accepted
 * for a requested run; for one marked not started (the feeder took the request but its answer was
 * lost — a timeout); and, late, for one already written off as lost (whose failure message then
 * stands beside the real one). Any other state throws (a report for a run nobody asked for is a bug).
 */
export function completeIngestRun(id: number, completion: IngestRunCompletion): IngestRunRow {
  const row = ingestRunById(id);
  if (!row) throw new Error(`No ingest run ${id}`);
  if (row.status !== "requested" && row.status !== "not_started" && row.status !== "lost") {
    throw new Error(`Ingest run ${id} is ${row.status}, not waiting for a report`);
  }
  const failedSteps = completion.steps ? completion.steps.filter((s) => !s.ok).length : null;
  const ok = completion.exit_code === 0 && (failedSteps ?? 0) === 0 && completion.steps != null;
  const now = new Date();
  db.transaction(() => {
    // A dry run is no run of the ledger: it leaves `recorded_at` as it was.
    db.prepare(
      `UPDATE ingest_runs SET status = ?, started_at = ?, finished_at = ?, exit_code = ?, failed_steps = ?,
         steps_json = ?, units_json = ?, progress_json = NULL, error = NULL, santander_outcome = ?, santander_note = ?, santander_state_json = ?,
         lider_outcome = ?, lider_note = ?, lider_state_json = ?, activity = ?, dry_run = ?,
         recorded_at = CASE WHEN ? THEN recorded_at ELSE ? END
       WHERE id = ?`
    ).run(
      ok ? "done" : "failed",
      completion.started_at,
      completion.finished_at,
      completion.exit_code,
      failedSteps,
      completion.steps ? JSON.stringify(completion.steps) : null,
      completion.units ? JSON.stringify(completion.units) : null,
      completion.santander?.outcome ?? null,
      completion.santander?.note ?? null,
      JSON.stringify(completion.santander_state),
      completion.lider?.outcome ?? null,
      completion.lider?.note ?? null,
      completion.lider_state ? JSON.stringify(completion.lider_state) : null,
      completion.activity ? 1 : 0,
      completion.dry_run ? 1 : 0,
      completion.dry_run ? 1 : 0,
      now.toISOString(),
      id
    );
    // Before the conditions settle: they read the switches this report states (a dry run's too: they are the installation's).
    storeReportedSourceSwitches(completion.source_switches, now);
    if (!completion.dry_run) {
      recordIngestRunMessage(ingestRunById(id)!);
      settleBankLogins(id, completion, row.job_id);
      const poll = row.kind === "unit" ? row.poll : row.kind;
      if (completion.units && poll) resolveSwitchedOffIngestUnits(poll, completion.units);
    }
    // Its accounts came one by one, in the order the documents arrived: their colours are dealt again over all of them.
    if (!completion.dry_run) applyDefaultColors(db);
    // The run's queue job ends with it (a job already finished — a duplicate report — is left alone).
    if (row.job_id != null) {
      const job = jobById(row.job_id);
      if (job && (job.status === "running" || job.status === "lost" || job.status === "queued")) {
        completeJob(
          row.job_id,
          {
            ok,
            result: { ingest_run_id: id, exit_code: completion.exit_code, failed_steps: failedSteps, dry_run: completion.dry_run },
            error: ok ? null : `exit ${completion.exit_code}, ${failedSteps ?? "?"} failed step(s)`,
          },
          now
        );
      }
    }
  })();
  return ingestRunById(id)!;
}

export function listRecentIngestRuns(limit = 50): IngestRunRow[] {
  return db.prepare(`SELECT * FROM ingest_runs ORDER BY slot_at DESC, id DESC LIMIT ?`).all(limit) as IngestRunRow[];
}

/** The latest recorded runs of `kind` (reported or written off, never a dry run), newest first. */
export function listRecordedIngestRuns(kind: IngestPollKind, limit: number): IngestRunRow[] {
  return db
    .prepare(
      `SELECT * FROM ingest_runs WHERE kind = ? AND recorded_at IS NOT NULL AND status IN ('done', 'failed')
       ORDER BY recorded_at DESC, id DESC LIMIT ?`
    )
    .all(kind, limit) as IngestRunRow[];
}

/** The latest recorded unit runs of `poll` (a unit run alone, by hand), newest first. */
export function listRecordedUnitRuns(poll: IngestPollKind, limit: number): IngestRunRow[] {
  return db
    .prepare(
      `SELECT * FROM ingest_runs WHERE kind = 'unit' AND poll = ? AND recorded_at IS NOT NULL AND status IN ('done', 'failed')
       ORDER BY recorded_at DESC, id DESC LIMIT ?`
    )
    .all(poll, limit) as IngestRunRow[];
}

/** The latest run of `kind` that was started (requested, finished or written off) — not a skipped slot. */
export function latestStartedIngestRun(kind: IngestPollKind): IngestRunRow | null {
  return (
    (db
      .prepare(
        `SELECT * FROM ingest_runs WHERE kind = ? AND status IN ('requested', 'done', 'failed', 'lost')
         ORDER BY requested_at DESC, id DESC LIMIT 1`
      )
      .get(kind) as IngestRunRow | undefined) ?? null
  );
}


/**
 * The report of a unit run by hand is its own message on its job: a keyless notification when it failed,
 * a log when it passed (a run that ran no step says so). One the server asked for writes none: what it
 * was asked for reports it (`fintualGoalsRead.ts`). Neither raises `ingest:hourly`,
 * `ingest:nightly` or its unit's key; the steps it passes end the open keys they cover (`resolveCoveredIngestUnits`). A dry run records nothing.
 */
function recordUnitRunMessage(row: IngestRunRow, steps: readonly DailyRunStep[]): void {
  if (row.dry_run === 1 || !row.poll || !row.unit) return;
  const job = row.job_id == null ? null : jobById(row.job_id);
  if (job && jobPayload<{ manual?: true }>(job).manual !== true) {
    resolveCoveredIngestUnits();
    return;
  }
  const label = pollUnitTable(row.poll)[row.unit]?.label ?? row.unit;
  const poll = POLL_NAMES[row.poll];
  const failed = steps.some(isLoudFailure);
  const body = steps.length > 0 ? formatRunStepLines(steps).join("\n") : "No step ran: every step of the unit was left out by its gates.";
  insertAppMessage(failed ? "notification" : "log", failed ? `Unit failed: ${label} (${poll})` : `Unit ran: ${label} (${poll})`, body, { jobId: row.job_id });
  resolveCoveredIngestUnits();
}

/**
 * A command run by hand, as it reported itself (`ingestHandRunReportSchema`): the installation's
 * switches are stored as a run's are, and, unless it was a dry run, the step's keyed notices are
 * settled as a run's (the same keys open and end whoever ran the command), the default colours are dealt
 * again as at a run's end, and a log says what ran.
 * It raises and resolves no `ingest:<poll>` and no unit's key: it answers no slot, and the person
 * who ran it read its failure.
 */
export function recordHandRun(report: IngestHandRunReport, now: Date = new Date()): { raised: string[]; resolved: string[] } {
  return db.transaction(() => {
    storeReportedSourceSwitches(report.source_switches, now);
    if (report.dry_run || report.steps.length === 0) return { raised: [], resolved: [] };
    const settled = settleKeyedNotices(report.steps);
    applyDefaultColors(db);
    const failed = report.steps.some((s) => !s.ok);
    insertAppMessage("log", `${failed ? "Run by hand failed" : "Run by hand"}: ${report.command}`, formatRunStepLines(report.steps).join("\n"));
    return settled;
  })();
}
