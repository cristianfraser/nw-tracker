import {
  INGEST_RUN_STAGES,
  ingestRunPlannedUnitSchema,
  ingestRunProgressSchema,
  ingestRunProgressShapeProblem,
  ingestRunShapeProblem,
  ingestRunUnitSchema,
  type IngestRunPlannedUnit,
  type IngestRunUnitSkip,
  type IngestRunUnitState,
} from "nw-tracker-contracts";
import { parseJsonWith } from "nw-tracker-contracts/formats/json";
import type {
  IngestRunPipelineAnnotation,
  IngestRunPipelineEdge,
  IngestRunPipelineResponse,
  IngestRunPipelineStep,
  IngestRunPipelineUnit,
  IngestRunPipelineUnitStatus,
  IngestRunSummary,
} from "nw-tracker-contracts/dto/sync";
import type { DailyRunStep } from "./dailyRunLog.js";
import { ingestRunReportSteps, type IngestRunRow } from "./ingestRuns.js";

/**
 * One ingest run laid out for the Activity page's pipeline view (`GET
 * /api/import-sync/ingest-runs/:id/pipeline`): the poll's units in their stages, each with its
 * steps and a status, the dependencies between them, and the lines worth reading first. The view
 * only picks: every grouping, count and status is decided here.
 */

export function ingestRunSummary(row: IngestRunRow): IngestRunSummary {
  return {
    id: row.id,
    kind: row.kind,
    poll: row.poll,
    unit: row.unit,
    status: row.status,
    reason: row.reason,
    requested_at: row.requested_at,
    finished_at: row.finished_at,
    failed_steps: row.failed_steps,
    error: row.error,
  };
}

const storedUnitsSchema = ingestRunUnitSchema.array();
const storedPlannedUnitsSchema = ingestRunPlannedUnitSchema.array();

/** A step's notices as the view lists them: its own, what it only logged, then its keyed notices' texts (each an open condition on the Activity page). */
function stepNoticeLines(s: DailyRunStep): string[] {
  return [...(s.notices ?? []), ...(s.logged ?? []), ...(s.keyed_notices?.notices ?? []).map((n) => n.text)];
}

function pipelineStep(s: DailyRunStep): IngestRunPipelineStep {
  return {
    label: s.label,
    ok: s.ok,
    timed_out: s.timed_out === true,
    seconds: s.seconds ?? null,
    problems: s.problems ?? [],
    notices: stepNoticeLines(s),
    found: s.found ?? null,
    nothing: s.nothing ?? null,
    first_read: s.first_read ?? null,
  };
}

function runSeconds(row: IngestRunRow): number | null {
  if (!row.started_at || !row.finished_at) return null;
  return Math.max(0, Math.round((Date.parse(row.finished_at) - Date.parse(row.started_at)) / 1000));
}

/**
 * The steps the view lists: the report's. None for a run in flight or a skipped slot, nor for one
 * that reported nothing but has its `error` (lost, never started: the pane shows the error itself);
 * a run that reported no steps and no error gets the line that stands for it.
 */
function reportSteps(row: IngestRunRow): DailyRunStep[] {
  if (row.status === "requested" || row.status === "skipped") return [];
  if (row.steps_json == null && row.error != null) return [];
  return ingestRunReportSteps(row);
}

function stepAnnotations(steps: readonly DailyRunStep[], unitId: string | null): IngestRunPipelineAnnotation[] {
  const out: IngestRunPipelineAnnotation[] = [];
  for (const s of steps) {
    if (!s.ok) {
      out.push({ kind: s.timed_out ? "timed_out" : "error", unit_id: unitId, step_label: s.label, lines: s.problems ?? [], blocked_units: [], blocked_by: [] });
    }
    const notices = stepNoticeLines(s);
    if (notices.length > 0) out.push({ kind: "notice", unit_id: unitId, step_label: s.label, lines: notices, blocked_units: [], blocked_by: [] });
  }
  return out;
}

/** A unit as the layout reads it: as declared, where it stands (`pending`: not started yet) and the steps its gates skipped. */
type LaidUnit = IngestRunPlannedUnit & { state: IngestRunUnitState | "pending"; skipped?: readonly IngestRunUnitSkip[] };

/** A step that started and has not ended, by its unit. */
type RunningSteps = ReadonlyMap<string, { label: string; started_at: string }>;

function unitStatus(unit: LaidUnit, steps: readonly DailyRunStep[]): IngestRunPipelineUnitStatus {
  if (unit.state === "pending") return "pending";
  if (unit.state === "running") return "running";
  if (unit.state === "not_started") return "blocked";
  if (unit.state === "threw") return "failed";
  const failed = steps.filter((s) => !s.ok);
  if (failed.some((s) => !s.timed_out)) return "failed";
  if (failed.length > 0) return "timed_out";
  // Ran, and every step counted zero (never a step that counted nothing at all, nor one with a notice).
  if (steps.length > 0) return steps.every((s) => s.found === 0 && stepNoticeLines(s).length === 0) ? "quiet" : "ok";
  return (unit.skipped?.length ?? 0) > 0 ? "skipped" : "idle";
}

/** The declared waits less those another path already implies (`a → c` drops when `a → b → c`). */
function reducedEdges(units: readonly IngestRunPlannedUnit[]): { from: string; to: string }[] {
  const after = new Map(units.map((u) => [u.id, u.after]));
  const reach = new Map<string, Set<string>>();
  const ancestors = (id: string): Set<string> => {
    const known = reach.get(id);
    if (known) return known;
    const set = new Set<string>();
    for (const a of after.get(id) ?? []) {
      set.add(a);
      for (const b of ancestors(a)) set.add(b);
    }
    reach.set(id, set);
    return set;
  };
  const edges: { from: string; to: string }[] = [];
  for (const u of units) {
    for (const a of u.after) {
      const implied = u.after.some((other) => other !== a && ancestors(other).has(a));
      if (!implied) edges.push({ from: a, to: u.id });
    }
  }
  return edges;
}

const BAD: ReadonlySet<IngestRunPipelineUnitStatus> = new Set(["failed", "timed_out", "blocked"]);

function emptyCounts(): Record<IngestRunPipelineUnitStatus, number> {
  return { ok: 0, quiet: 0, failed: 0, timed_out: 0, blocked: 0, skipped: 0, idle: 0, pending: 0, running: 0 };
}

function stagesOf(units: readonly IngestRunPlannedUnit[], status: ReadonlyMap<string, IngestRunPipelineUnitStatus>): IngestRunPipelineResponse["stages"] {
  return INGEST_RUN_STAGES.flatMap((stage) => {
    const ids = units.filter((u) => u.stage === stage).map((u) => u.id);
    if (ids.length === 0) return [];
    return [{ stage, unit_ids: ids, bad: ids.filter((id) => BAD.has(status.get(id)!)).length }];
  });
}

/**
 * A run in flight drawn from the shape its feeder sent at the start and the latest progress it sent
 * since: every unit as declared, each `pending` until it starts, `running` until it settles, then
 * as a finished run's; the steps that ended under their units, read like a report's.
 */
function inFlightPipeline(run: IngestRunPipelineResponse["run"], row: IngestRunRow, plannedJson: string): IngestRunPipelineResponse {
  const planned = parseJsonWith(storedPlannedUnitsSchema, plannedJson, `ingest run ${row.id} planned units`);
  const problem = ingestRunShapeProblem(planned, null);
  if (problem) throw new Error(`ingest run ${row.id}: stored planned shape does not hold: ${problem}`);
  const progress = row.progress_json == null ? null : parseJsonWith(ingestRunProgressSchema, row.progress_json, `ingest run ${row.id} progress`);
  if (progress) {
    const misfit = ingestRunProgressShapeProblem(progress, planned);
    if (misfit) throw new Error(`ingest run ${row.id}: stored progress does not fit its shape: ${misfit}`);
  }
  const reported = new Map((progress?.units ?? []).map((u) => [u.id, u]));
  const units: LaidUnit[] = planned.map((u) => {
    const r = reported.get(u.id);
    return { ...u, state: r?.state ?? "pending", skipped: r?.skipped };
  });
  const running = new Map((progress?.running ?? []).map((r) => [r.unit, { label: r.label, started_at: r.started_at }]));
  return layoutPipeline(run, units, progress?.steps ?? [], running);
}

export function buildIngestRunPipeline(row: IngestRunRow): IngestRunPipelineResponse {
  const run = { ...ingestRunSummary(row), started_at: row.started_at, seconds: runSeconds(row), dry_run: row.dry_run === 1 };
  if (row.status === "requested" && row.planned_units_json != null) return inFlightPipeline(run, row, row.planned_units_json);
  const steps = reportSteps(row);
  if (row.units_json == null) {
    const flat = steps.map(pipelineStep);
    return { run, layout: "steps", counts: emptyCounts(), stages: [], units: [], edges: [], steps: flat, annotations: stepAnnotations(steps, null) };
  }

  const declared = parseJsonWith(storedUnitsSchema, row.units_json, `ingest run ${row.id} units`);
  const problem = ingestRunShapeProblem(declared, steps);
  if (problem) throw new Error(`ingest run ${row.id}: stored shape does not hold: ${problem}`);
  const units: LaidUnit[] = declared.map(({ outcome, ...u }) => ({ ...u, state: outcome }));
  return layoutPipeline(run, units, steps, new Map());
}

/**
 * The pipeline of a run's units, finished or in flight: each unit's steps (`steps` in the order
 * they are listed; one without a unit is a loose line) and status, the counts, the stages, the
 * edges and the annotations of the steps that ended.
 */
function layoutPipeline(
  run: IngestRunPipelineResponse["run"],
  declared: readonly LaidUnit[],
  steps: readonly DailyRunStep[],
  running: RunningSteps
): IngestRunPipelineResponse {
  const stepsOf = new Map<string, DailyRunStep[]>(declared.map((u) => [u.id, []]));
  const loose: DailyRunStep[] = [];
  for (const s of steps) (s.unit === undefined ? loose : stepsOf.get(s.unit)!).push(s);
  const status = new Map(declared.map((u) => [u.id, unitStatus(u, stepsOf.get(u.id)!)]));
  const counts = emptyCounts();
  const annotations: IngestRunPipelineAnnotation[] = [];
  const units: IngestRunPipelineUnit[] = declared.map((u) => {
    const own = stepsOf.get(u.id)!;
    const st = status.get(u.id)!;
    counts[st] += 1;
    const blockedBy = st === "blocked" ? u.after.filter((a) => BAD.has(status.get(a)!)) : [];
    annotations.push(...stepAnnotations(own, u.id));
    return {
      id: u.id,
      label: u.label,
      stage: u.stage,
      after: u.after,
      status: st,
      seconds: own.length > 0 ? own.reduce((n, s) => n + (s.seconds ?? 0), 0) : null,
      steps: own.map(pipelineStep),
      skipped: (u.skipped ?? []).map((k) => ({ label: k.label, reason: k.reason })),
      failed_step: own.find((s) => !s.ok)?.label ?? null,
      notice_count: own.reduce((n, s) => n + stepNoticeLines(s).length, 0),
      blocked_by: blockedBy,
      running_step: st === "running" ? (running.get(u.id) ?? null) : null,
    };
  });
  annotations.push(...stepAnnotations(loose, null));
  // Every unit that did not start is one line: the failed units that held them, and their names.
  const blocked = units.filter((u) => u.status === "blocked");
  if (blocked.length > 0) {
    const causes = new Set(blocked.flatMap((u) => u.blocked_by).filter((id) => status.get(id) !== "blocked"));
    annotations.push({
      kind: "blocked",
      unit_id: blocked[0]!.id,
      step_label: null,
      lines: [],
      blocked_units: blocked.map((u) => u.id),
      blocked_by: declared.map((u) => u.id).filter((id) => causes.has(id)),
    });
  }

  const stages = stagesOf(declared, status);
  const edges: IngestRunPipelineEdge[] = reducedEdges(declared).map((e) => ({
    ...e,
    blocked: BAD.has(status.get(e.from)!) && status.get(e.to) === "blocked",
  }));

  return { run, layout: "pipeline", counts, stages, units, edges, steps: loose.map(pipelineStep), annotations };
}
