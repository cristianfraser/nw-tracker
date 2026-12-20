import { DAILY_POLL_UNITS, HOURLY_POLL_UNITS, ingestRunShapeProblem, type IngestRunUnit } from "nw-tracker-contracts";
import { afterAll, describe, expect, it } from "vitest";
import type { DailyRunStep } from "./dailyRunLog.js";
import { db } from "./db.js";
import { demoRunShape, hourlyPlan, nightlyPlan, type RunPlan } from "./demoData/ingestHistory.js";
import { stream } from "./demoData/rng.js";
import { buildIngestRunPipeline } from "./ingestRunPipeline.js";
import { completeIngestRun, ingestRunById, type IngestRunRow } from "./ingestRuns.js";

/** A finished run as `ingest_runs` holds it; only the columns the pipeline reads matter. */
function row(steps: DailyRunStep[] | null, units: IngestRunUnit[] | null, status: IngestRunRow["status"] = "failed"): IngestRunRow {
  return {
    id: 1,
    kind: "nightly",
    poll: null,
    unit: null,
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
    expect(p.counts).toEqual({ ok: 3, quiet: 0, failed: 1, timed_out: 1, blocked: 1, skipped: 0, idle: 1, pending: 0, running: 0 });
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

  it("calls a unit quiet only when every step counted zero: a step with no count, a nonzero count or a notice keeps it ok", () => {
    const units: IngestRunUnit[] = ["a", "b", "c", "d"].map((id) => ({ id, label: id, stage: "start", after: [], outcome: "ran" }));
    const steps: DailyRunStep[] = [
      { label: "a1", ok: true, seconds: 1, unit: "a", found: 0 },
      { label: "a2", ok: true, seconds: 1, unit: "a", found: 0, nothing: "no staged receipts" },
      { label: "b1", ok: true, seconds: 1, unit: "b", found: 0 },
      { label: "b2", ok: true, seconds: 1, unit: "b" },
      { label: "c1", ok: true, seconds: 1, unit: "c", found: 2 },
      { label: "d1", ok: true, seconds: 1, unit: "d", found: 0, notices: ["held A.pdf"] },
    ];
    const p = buildIngestRunPipeline(row(steps, units, "done"));
    expect(p.units.map((x) => [x.id, x.status])).toEqual([["a", "quiet"], ["b", "ok"], ["c", "ok"], ["d", "ok"]]);
    expect(p.counts).toMatchObject({ ok: 3, quiet: 1 });
    expect(p.units[0]!.steps[1]).toMatchObject({ found: 0, nothing: "no staged receipts" });
    expect(p.units[1]!.steps[1]).toMatchObject({ found: null, nothing: null });
  });

  it("lists a step's keyed notices among its notices", () => {
    const units: IngestRunUnit[] = [{ id: "a", label: "a", stage: "start", after: [], outcome: "ran" }];
    const keyed = { families: ["racional-detail" as const], notices: [{ key: "ingest-notice:racional-detail:racional", text: "2 rows unopened" }] };
    const p = buildIngestRunPipeline(row([{ label: "a1", ok: true, seconds: 1, unit: "a", found: 0, notices: ["held A.pdf"], keyed_notices: keyed }], units, "done"));
    expect(p.units[0]).toMatchObject({ status: "ok", notice_count: 2 });
    expect(p.units[0]!.steps[0]!.notices).toEqual(["held A.pdf", "2 rows unopened"]);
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
    expect(p.counts).toEqual({ ok: 0, quiet: 0, failed: 0, timed_out: 0, blocked: 0, skipped: 0, idle: 0, pending: 4, running: 0 });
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
    expect(p.counts).toEqual({ ok: 1, quiet: 0, failed: 1, timed_out: 0, blocked: 1, skipped: 0, idle: 0, pending: 1, running: 1 });
    expect(p.annotations).toEqual([
      { kind: "error", unit_id: "session", step_label: "open session", lines: ["login refused"], blocked_units: [], blocked_by: [] },
      { kind: "blocked", unit_id: "imports", step_label: null, lines: [], blocked_units: ["imports"], blocked_by: ["session"] },
    ]);
    expect(() => buildIngestRunPipeline({ ...inFlight, progress_json: JSON.stringify({ ...progress, units: [{ id: "ghost", state: "ran" }], running: [] }) })).toThrow("does not fit its shape");
    // A unit that settled with no step but its gates' skips reads as skipped while the run goes on.
    const skippedMail = { ...progress, units: [{ id: "mail", state: "ran", skipped: [{ label: "fetch mail", reason: "nothing due" }] }], steps: [], running: [] };
    const q = buildIngestRunPipeline({ ...inFlight, progress_json: JSON.stringify(skippedMail) });
    expect([q.units[0]!.status, q.units[0]!.skipped]).toEqual(["skipped", [{ label: "fetch mail", reason: "nothing due" }]]);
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

describe("skipped steps", () => {
  it("shows a unit whose gates named why it ran nothing as skipped, and lists a running unit's skips beside its steps", () => {
    const units: IngestRunUnit[] = [
      { ...u("santander", "start"), skipped: [{ label: "Santander balance poll", reason: "the 22:00 run starts in 30 min and reads it" }] },
      { ...u("shipments", "start"), skipped: [{ label: "Track shipments", reason: "no shipment due a carrier read" }] },
      u("quiet", "settle"),
    ];
    const steps: DailyRunStep[] = [{ label: "Shipment check", ok: true, seconds: 7, unit: "shipments" }];
    const p = buildIngestRunPipeline(row(steps, units, "done"));
    expect(p.units.map((x) => [x.id, x.status])).toEqual([
      ["santander", "skipped"],
      ["shipments", "ok"],
      ["quiet", "idle"],
    ]);
    expect(p.counts).toEqual({ ok: 1, quiet: 0, failed: 0, timed_out: 0, blocked: 0, skipped: 1, idle: 1, pending: 0, running: 0 });
    expect(p.stages.find((st) => st.stage === "start")!.bad).toBe(0);
    const shipments = p.units.find((x) => x.id === "shipments")!;
    expect([shipments.steps.map((st) => st.label), shipments.skipped]).toEqual([
      ["Shipment check"],
      [{ label: "Track shipments", reason: "no shipment due a carrier read" }],
    ]);
    expect(p.units.find((x) => x.id === "santander")!.seconds).toBeNull();
  });
});

describe("the demo's ingest history", () => {
  /** Every generated run goes through the page's own builder, as the Activity page reads it. */
  function expectPipelineOf(plan: RunPlan): void {
    const shape = demoRunShape(plan.kind, plan.steps, plan.skipped);
    const table = plan.kind === "nightly" ? DAILY_POLL_UNITS : HOURLY_POLL_UNITS;
    expect(shape.units.map((u) => u.id)).toEqual(Object.keys(table));
    expect(shape.units.map((u) => [...u.after].sort())).toEqual(Object.values(table).map((u) => [...u.after].sort()));
    expect(ingestRunShapeProblem(shape.units, shape.steps)).toBeNull();
    const failed = plan.steps.some((s) => !s.ok);
    const p = buildIngestRunPipeline(row(shape.steps, shape.units, failed ? "failed" : "done"));
    expect(p.counts.idle).toBe(0);
    expect(Object.values(p.counts).reduce((a, b) => a + b, 0)).toBe(Object.keys(table).length);
    // A unit the demo does not simulate is drawn skipped, with its reason.
    for (const u of shape.units) {
      const ran = shape.steps.some((s) => s.unit === u.id);
      if (!ran) expect(u.skipped?.length).toBeGreaterThan(0);
    }
  }

  it("lays a generated nightly and hourly out in the real poll's units", () => {
    const r = stream(1, "pipeline-test");
    expectPipelineOf(nightlyPlan(r, "2026-03-10", true, true, false, stream(1, "lider")));
    expectPipelineOf(nightlyPlan(r, "2026-03-11", false, false, true, null));
    const slot = new Date("2026-03-10T15:30:00Z");
    const doc = { label: "Santander e-mail documents", what: "statement" } as const;
    expectPipelineOf(hourlyPlan(r, slot, [doc], true, false, false, stream(1, "lider")));
    expectPipelineOf(hourlyPlan(r, slot, [], true, true, true, stream(1, "lider")));
    expectPipelineOf(hourlyPlan(r, new Date("2026-03-10T01:00:00Z"), [], false, false, false, stream(1, "lider")));
  });

  it("records Lider BCI and the imports' skips with the runner's own words", () => {
    const r = stream(1, "pipeline-lider");
    const unit = (plan: RunPlan, id: string) => demoRunShape(plan.kind, plan.steps, plan.skipped).units.find((x) => x.id === id)!;
    // A late poll at 22:00 (01:00 UTC-3 in March): the server leaves Lider out, the import has nothing read.
    const quiet = hourlyPlan(r, new Date("2026-03-10T01:00:00Z"), [], false, false, false, stream(1, "lider"));
    expect(unit(quiet, "lider-fetch").skipped).toEqual([
      { label: "fetch Lider BCI (hourly)", reason: expect.stringContaining("the daily run starts in 30 min and reads it") },
    ]);
    expect(unit(quiet, "lider-import").skipped).toEqual([{ label: "Lider BCI movements (hourly)", reason: "no Lider BCI listing was read this hour" }]);
    expect(quiet.steps.some((s) => s.label.includes("Lider"))).toBe(false);
    // An hour with no document: every import step the runner would skip says why.
    const imports = unit(quiet, "imports");
    expect(imports.skipped).toEqual([
      { label: "inbox pipeline", reason: "nothing new staged" },
      { label: "Fintual e-mail movements (apply)", reason: "no new broker mail" },
      { label: "Racional e-mail movements (apply)", reason: "no new broker mail" },
      { label: "Fintual Acciones dividend breakdowns (apply)", reason: "no new document" },
      { label: "Apple receipts", reason: "no new mail" },
    ]);
    expect(JSON.stringify(imports)).not.toContain("not simulated");
    // An ordinary hour reads Lider and judges its capture; a document hour runs the inbox pipeline.
    const doc = { label: "Santander e-mail documents", what: "statement" } as const;
    const busy = hourlyPlan(r, new Date("2026-03-10T15:30:00Z"), [doc], true, false, false, stream(1, "lider"));
    expect(busy.steps.map((s) => s.label)).toEqual(
      expect.arrayContaining(["fetch Lider BCI (hourly)", "Lider BCI movements (hourly)", "CC bank cupo check (Lider BCI)", "inbox pipeline"])
    );
    expect(unit(busy, "lider-fetch").skipped).toBeUndefined();
    expect(unit(busy, "imports").skipped?.map((x) => x.label)).not.toContain("inbox pipeline");
    // The nightly runs its own Lider steps; a person with no BCI card that day says nothing of Lider.
    expect(nightlyPlan(r, "2026-03-10", false, false, false, stream(1, "lider")).steps.map((s) => s.label)).toEqual(
      expect.arrayContaining(["fetch Lider BCI", "Lider BCI movements"])
    );
    const noCard = nightlyPlan(r, "2026-03-10", false, false, false, null);
    expect(unit(noCard, "lider-fetch").skipped).toEqual([{ label: "Lider BCI session", reason: "not simulated on the demo" }]);
  });

  it("refuses a step in no unit and a skip for an unknown unit", () => {
    expect(() => demoRunShape("hourly", [{ label: "Racional", ok: true, seconds: 1 }])).toThrow("is in no unit");
    expect(() => demoRunShape("hourly", [], { ghost: [{ label: "x", reason: "y" }] })).toThrow("unknown unit");
  });

  it("holds every stored run of the Vitest person's history to the real table", () => {
    const rows = db.prepare(`SELECT id FROM ingest_runs WHERE units_json IS NOT NULL AND kind IN ('nightly', 'hourly') AND dry_run = 0`).all() as { id: number }[];
    expect(rows.length).toBeGreaterThan(0);
    for (const { id } of rows) {
      const run = ingestRunById(id)!;
      const units = JSON.parse(run.units_json!) as IngestRunUnit[];
      const steps = JSON.parse(run.steps_json!) as DailyRunStep[];
      expect(ingestRunShapeProblem(units, steps)).toBeNull();
      const table = run.kind === "nightly" ? DAILY_POLL_UNITS : HOURLY_POLL_UNITS;
      expect(units.map((u) => u.id)).toEqual(Object.keys(table));
      const p = buildIngestRunPipeline(run);
      expect(p.counts.idle).toBe(0);
    }
  });
});
