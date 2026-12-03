import type { IngestRunUnit } from "nw-tracker-contracts";
import { afterAll, describe, expect, it } from "vitest";
import type { DailyRunStep } from "./dailyRunLog.js";
import { db } from "./db.js";
import { DEMO_HOURLY_UNITS, DEMO_NIGHTLY_UNITS, demoRunShape } from "./demoData/ingestHistory.js";
import { buildIngestRunPipeline } from "./ingestRunPipeline.js";
import { completeIngestRun, ingestRunById, type IngestRunRow } from "./ingestRuns.js";

/** A finished run as `ingest_runs` holds it; only the columns the pipeline reads matter. */
function row(steps: DailyRunStep[] | null, units: IngestRunUnit[] | null, status: IngestRunRow["status"] = "failed"): IngestRunRow {
  return {
    id: 1,
    kind: "nightly",
    slot_at: "2099-01-01T04:00:00.000Z",
    status,
    reason: "slot",
    requested_at: "2099-01-01T04:00:00.000Z",
    started_at: "2099-01-01T04:00:01.000Z",
    finished_at: "2099-01-01T04:12:33.000Z",
    exit_code: status === "done" ? 0 : 1,
    failed_steps: steps ? steps.filter((s) => !s.ok).length : null,
    steps_json: steps ? JSON.stringify(steps) : null,
    units_json: units ? JSON.stringify(units) : null,
    planned_units_json: null,
    progress_json: null,
    error: status === "lost" ? "no heartbeat" : status === "not_started" ? "ingest service unreachable" : null,
    santander_request: null,
    santander_request_reason: null,
    santander_outcome: null,
    santander_note: null,
    santander_state_json: null,
    activity: 0,
    dry_run: 0,
    job_id: null,
    metlife_request: null,
    metlife_request_reason: null,
    lider_request: null,
    lider_request_reason: null,
    lider_outcome: null,
    lider_note: null,
    lider_state_json: null,
    recorded_at: "2099-01-01T04:12:33.000Z",
  };
}

const u = (id: string, stage: IngestRunUnit["stage"], after: string[] = [], outcome: IngestRunUnit["outcome"] = "ran"): IngestRunUnit => ({
  id,
  label: `${id} label`,
  stage,
  after,
  outcome,
});

describe("buildIngestRunPipeline", () => {
  it("lays a run with a shape out by stage, with statuses, reduced edges and annotations in declared order", () => {
    const units = [
      u("mail", "start"),
      u("session", "start"),
      u("inbox", "feeds", ["mail"]),
      u("imports", "feeds", ["session"]),
      // Waits for mail both directly and through inbox: the direct edge is implied.
      u("settle", "settle", ["mail", "inbox"]),
      u("statements", "close", ["imports"], "not_started"),
      u("quiet", "settle"),
    ];
    const steps: DailyRunStep[] = [
      { label: "fetch mail", ok: true, seconds: 3, unit: "mail", notices: ["held A.pdf"] },
      { label: "fetch session", ok: false, seconds: 600, timed_out: true, problems: ["timed out after 10 min"], unit: "session" },
      { label: "inbox pipeline", ok: true, seconds: 5, unit: "inbox" },
      { label: "import card", ok: false, seconds: 2, problems: ["line 1", "line 2"], unit: "imports" },
      { label: "settle a", ok: true, seconds: 1, unit: "settle" },
      { label: "settle b", ok: true, seconds: 2, unit: "settle" },
    ];
    const p = buildIngestRunPipeline(row(steps, units));
    expect(p.layout).toBe("pipeline");
    expect(p.run.seconds).toBe(752);
    expect(p.units.map((x) => [x.id, x.status])).toEqual([
      ["mail", "ok"],
      ["session", "timed_out"],
      ["inbox", "ok"],
      ["imports", "failed"],
      ["settle", "ok"],
      ["statements", "blocked"],
      ["quiet", "idle"],
    ]);
    expect(p.counts).toEqual({ ok: 3, failed: 1, timed_out: 1, blocked: 1, idle: 1, pending: 0, running: 0 });
    expect(p.stages).toEqual([
      { stage: "start", unit_ids: ["mail", "session"], bad: 1 },
      { stage: "feeds", unit_ids: ["inbox", "imports"], bad: 1 },
      { stage: "settle", unit_ids: ["settle", "quiet"], bad: 0 },
      { stage: "close", unit_ids: ["statements"], bad: 1 },
    ]);
    expect(p.edges).toEqual([
      { from: "mail", to: "inbox", blocked: false },
      { from: "session", to: "imports", blocked: false },
      { from: "inbox", to: "settle", blocked: false },
      { from: "imports", to: "statements", blocked: true },
    ]);
    const settle = p.units.find((x) => x.id === "settle")!;
    expect([settle.seconds, settle.steps.length, settle.failed_step]).toEqual([3, 2, null]);
    expect(p.units.find((x) => x.id === "imports")!.failed_step).toBe("import card");
    expect(p.units.find((x) => x.id === "statements")!.blocked_by).toEqual(["imports"]);
    expect(p.units.find((x) => x.id === "quiet")!.seconds).toBeNull();
    const none = { blocked_units: [], blocked_by: [] };
    expect(p.annotations).toEqual([
      { kind: "notice", unit_id: "mail", step_label: "fetch mail", lines: ["held A.pdf"], ...none },
      { kind: "timed_out", unit_id: "session", step_label: "fetch session", lines: ["timed out after 10 min"], ...none },
      { kind: "error", unit_id: "imports", step_label: "import card", lines: ["line 1", "line 2"], ...none },
      { kind: "blocked", unit_id: "statements", step_label: null, lines: [], blocked_units: ["statements"], blocked_by: ["imports"] },
    ]);
    expect(p.units.find((x) => x.id === "settle")!.after).toEqual(["mail", "inbox"]);
    expect(p.steps).toEqual([]);
  });

  it("folds every unit that did not start into one annotation naming the failed units that held them", () => {
    const p = buildIngestRunPipeline(
      row(
        [{ label: "import", ok: true, seconds: 1, unit: "imports" }],
        [u("imports", "feeds", [], "threw"), u("checks", "feeds", ["imports"], "not_started"), u("close", "close", ["checks"], "not_started")]
      )
    );
    expect(p.annotations.filter((a) => a.kind === "blocked")).toEqual([{ kind: "blocked", unit_id: "checks", step_label: null, lines: [], blocked_units: ["checks", "close"], blocked_by: ["imports"] }]);
    expect(p.units.find((x) => x.id === "close")!.blocked_by).toEqual(["checks"]);
  });

  it("counts a unit that threw as failed and lists the runner's crash line outside the units", () => {
    const p = buildIngestRunPipeline(
      row(
        [
          { label: "fetch mail", ok: true, seconds: 1, unit: "mail" },
          { label: "runner crashed", ok: false, seconds: 0, problems: ["bug"] },
        ],
        [u("mail", "start", [], "threw")]
      )
    );
    expect(p.units[0]!.status).toBe("failed");
    expect(p.steps.map((s) => s.label)).toEqual(["runner crashed"]);
    expect(p.annotations).toEqual([{ kind: "error", unit_id: null, step_label: "runner crashed", lines: ["bug"], blocked_units: [], blocked_by: [] }]);
  });

  it("lists the steps of a run without a shape, and none for a run in flight, lost or never started", () => {
    const old = buildIngestRunPipeline(row([{ label: "fetch", ok: true, seconds: 2 }], null, "done"));
    expect([old.layout, old.steps.map((s) => s.label), old.units, old.stages]).toEqual(["steps", ["fetch"], [], []]);
    const lost = buildIngestRunPipeline(row(null, null, "lost"));
    expect([lost.steps, lost.annotations, lost.run.error]).toEqual([[], [], "no heartbeat"]);
    // A failed report with no steps and no error keeps the line that stands for it.
    expect(buildIngestRunPipeline(row(null, null, "failed")).steps.map((s) => s.label)).toEqual(["runner reported no steps (exit 1)"]);
    expect(buildIngestRunPipeline(row(null, null, "requested")).steps).toEqual([]);
    expect(buildIngestRunPipeline(row(null, null, "not_started")).annotations).toEqual([]);
  });

  it("throws on a stored shape that does not hold", () => {
    expect(() => buildIngestRunPipeline(row([{ label: "x", ok: true, unit: "ghost" }], [u("mail", "start")]))).toThrow("names unknown unit ghost");
  });
});

describe("completeIngestRun stores the run's shape", () => {
  const ids: number[] = [];
  afterAll(() => {
    if (ids.length) db.prepare(`DELETE FROM ingest_runs WHERE id IN (${ids.map(() => "?").join(",")})`).run(...ids);
  });

  it("draws a run in flight from its planned shape, every unit pending, and says it is running without one", () => {
    const planned = [u("mail", "start"), u("session", "start"), u("inbox", "feeds", ["mail"]), u("settle", "settle", ["mail", "inbox", "session"])].map(
      ({ id, label, stage, after }) => ({ id, label, stage, after })
    );
    const inFlight = { ...row(null, null, "requested"), finished_at: null, recorded_at: null, planned_units_json: JSON.stringify(planned) };
    const p = buildIngestRunPipeline(inFlight);
    expect(p.layout).toBe("pipeline");
    expect(p.units.every((x) => x.status === "pending" && x.steps.length === 0 && x.seconds === null)).toBe(true);
    expect(p.counts).toEqual({ ok: 0, failed: 0, timed_out: 0, blocked: 0, idle: 0, pending: 4, running: 0 });
    expect(p.stages.map((s) => [s.stage, s.unit_ids, s.bad])).toEqual([
      ["start", ["mail", "session"], 0],
      ["feeds", ["inbox"], 0],
      ["settle", ["settle"], 0],
    ]);
    // mail → settle is implied by mail → inbox → settle.
    expect(p.edges).toEqual([
      { from: "mail", to: "inbox", blocked: false },
      { from: "inbox", to: "settle", blocked: false },
      { from: "session", to: "settle", blocked: false },
    ]);
    expect([p.steps, p.annotations]).toEqual([[], []]);
    const noShape = buildIngestRunPipeline({ ...inFlight, planned_units_json: null });
    expect([noShape.layout, noShape.steps]).toEqual(["steps", []]);
  });

  it("draws a run in flight from its progress: ran, failed, running, blocked and pending units", () => {
    const planned = [
      u("mail", "start"),
      u("session", "start"),
      u("inbox", "feeds", ["mail"]),
      u("imports", "feeds", ["session"]),
      u("settle", "settle", ["inbox", "imports"]),
    ].map(({ id, label, stage, after }) => ({ id, label, stage, after }));
    const progress = {
      seq: 3,
      units: [
        { id: "mail", state: "ran" },
        { id: "session", state: "ran" },
        { id: "inbox", state: "running" },
        { id: "imports", state: "not_started" },
      ],
      steps: [
        { label: "fetch mail", ok: true, seconds: 2, unit: "mail" },
        { label: "open session", ok: false, seconds: 1, unit: "session", problems: ["login refused"] },
      ],
      running: [{ unit: "inbox", label: "file inbox", started_at: "2099-01-01T04:00:05.000Z" }],
    };
    const inFlight = {
      ...row(null, null, "requested"),
      finished_at: null,
      recorded_at: null,
      planned_units_json: JSON.stringify(planned),
      progress_json: JSON.stringify(progress),
    };
    const p = buildIngestRunPipeline(inFlight);
    expect(p.units.map((x) => [x.id, x.status])).toEqual([
      ["mail", "ok"],
      ["session", "failed"],
      ["inbox", "running"],
      ["imports", "blocked"],
      ["settle", "pending"],
    ]);
    expect(p.units.map((x) => x.running_step)).toEqual([null, null, { label: "file inbox", started_at: "2099-01-01T04:00:05.000Z" }, null, null]);
    expect(p.counts).toEqual({ ok: 1, failed: 1, timed_out: 0, blocked: 1, idle: 0, pending: 1, running: 1 });
    expect(p.annotations).toEqual([
      { kind: "error", unit_id: "session", step_label: "open session", lines: ["login refused"], blocked_units: [], blocked_by: [] },
      { kind: "blocked", unit_id: "imports", step_label: null, lines: [], blocked_units: ["imports"], blocked_by: ["session"] },
    ]);
    expect(() => buildIngestRunPipeline({ ...inFlight, progress_json: JSON.stringify({ ...progress, units: [{ id: "ghost", state: "ran" }], running: [] }) })).toThrow("does not fit its shape");
  });

  it("writes the reported units, and null from a feeder before the run shape", () => {
    const report = (units?: IngestRunUnit[]) => ({
      started_at: "2099-03-01T04:00:01.000Z",
      finished_at: "2099-03-01T04:01:00.000Z",
      exit_code: 0,
      steps: [{ label: "fetch mail", ok: true, seconds: 1, ...(units ? { unit: "mail" } : {}) }],
      dry_run: true,
      activity: false,
      santander: null,
      santander_state: { last_attempt_at: null, last_success_at: null, login_latched: false },
      lider: null,
      lider_state: null,
      ...(units ? { units } : {}),
    });
    for (const [slot, units] of [
      ["2099-03-01T04:00:00.000Z", [u("mail", "start")]],
      ["2099-03-02T04:00:00.000Z", undefined],
    ] as const) {
      const id = Number(
        db.prepare(`INSERT INTO ingest_runs (kind, slot_at, status, reason, requested_at) VALUES ('nightly', ?, 'requested', 'vitest-pipeline', ?)`).run(slot, slot)
          .lastInsertRowid
      );
      ids.push(id);
      completeIngestRun(id, report(units ? [...units] : undefined));
      const stored = ingestRunById(id)!;
      expect(stored.units_json === null ? null : JSON.parse(stored.units_json)).toEqual(units ?? null);
      expect(buildIngestRunPipeline(stored).layout).toBe(units ? "pipeline" : "steps");
    }
  });
});

describe("the demo's ingest history", () => {
  it("lays every demo step out in a unit of a shape that holds", () => {
    for (const table of [DEMO_NIGHTLY_UNITS, DEMO_HOURLY_UNITS]) {
      const steps = Object.values(table).flatMap((u) => u.steps.map((label) => ({ label, ok: true, seconds: 1 })));
      const shape = demoRunShape(table, steps);
      const p = buildIngestRunPipeline(row(shape.steps, shape.units, "done"));
      expect(p.counts.idle).toBe(0);
      expect(p.counts.ok).toBe(Object.keys(table).length);
    }
  });
});
