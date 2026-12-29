import fs from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import express from "express";
import type { AppMessagesAttentionResponse } from "nw-tracker-contracts/dto";
import type { ActivityFeedResponse, JobQueueResponse } from "nw-tracker-contracts/dto/sync";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { FINTUAL_GOALS_STEP_LABEL, SOURCE_IDS, type IngestRunCompletion, type IngestRunRequest } from "nw-tracker-contracts";
import { insertAppMessage } from "./appMessages.js";
import { HOURLY_RUN_CONDITION_KEY, NIGHTLY_RUN_CONDITION_KEY } from "./dailyRunLog.js";
import { db } from "./db.js";
import { requestFintualGoalsRead } from "./fintualGoalsReadRequest.js";
import { enqueueIngestUnitRun, startManualIngestUnitRun, type FeederAnswer } from "./ingestRunScheduler.js";
import { buildIngestCatalog, catalogRuns } from "./ingestCatalog.js";
import { buildIngestRunPipeline } from "./ingestRunPipeline.js";
import { buildJobQueuePayload } from "./jobQueueView.js";
import { claimJob, completeJob, enqueueJob } from "./jobQueue.js";
import { completeIngestRun, ingestRunById } from "./ingestRuns.js";
import { jobById, listJobsByStatus } from "./jobQueue.js";
import { jobQueueTick } from "./jobQueueExecutor.js";
import { loadPickInputs } from "./conditionTriage/picker.js";
import { registerSyncRoutes } from "./routes/sync.js";
import { clearJobs, setPersonJobHistoryAside } from "./test/jobQueueTestUtils.js";

// This file empties the queue and the run table around every test.
setPersonJobHistoryAside();

const AT = new Date("2099-06-10T18:40:00Z");

let messageIdFloor = 0;
function clear() {
  clearJobs();
  db.prepare(`DELETE FROM ingest_runs`).run();
  db.prepare(`DELETE FROM app_messages WHERE id > ?`).run(messageIdFloor);
}
beforeEach(() => {
  messageIdFloor = (db.prepare(`SELECT COALESCE(MAX(id), 0) AS m FROM app_messages`).get() as { m: number }).m;
  clear();
});
afterEach(clear);

function feeder() {
  const requests: IngestRunRequest[] = [];
  return {
    requests,
    request: async (r: IngestRunRequest): Promise<FeederAnswer> => {
      requests.push(r);
      return { status: "accepted" };
    },
  };
}

function report(over: Partial<IngestRunCompletion> = {}): IngestRunCompletion {
  return {
    started_at: "2099-06-10T18:40:05.000Z",
    finished_at: "2099-06-10T18:41:00.000Z",
    exit_code: 0,
    steps: [{ label: "AFC (apply)", ok: true, seconds: 20, unit: "afc" }],
    dry_run: false,
    activity: false,
    santander: null,
    santander_state: { last_attempt_at: null, last_success_at: null, login_latched: false },
    lider: null,
    lider_state: null,
    ...over,
  };
}

function messages(): { kind: string; title: string; condition_key: string | null }[] {
  return db.prepare(`SELECT kind, title, condition_key FROM app_messages WHERE id > ? ORDER BY id`).all(messageIdFloor) as never;
}

describe("running one unit of a poll", () => {
  it("queues one job per (poll, unit), absorbs a repeat, and refuses a unit the poll lacks", () => {
    const a = enqueueIngestUnitRun("nightly", "afc", AT);
    const again = enqueueIngestUnitRun("nightly", "afc", AT);
    expect(again.coalesced).toBe(true);
    expect(again.job.id).toBe(a.job.id);
    expect(enqueueIngestUnitRun("mail", "mail", AT).job.id).not.toBe(a.job.id);
    expect(() => enqueueIngestUnitRun("hourly", "afc", AT)).toThrow(/No unit afc in the hourly poll/);
    expect(jobById(a.job.id)).toMatchObject({ kind: "ingest.unit", enqueued_by: "manual", stale_after: null });
    expect(startManualIngestUnitRun("nightly", "afc", AT, false)).toMatchObject({ status: "refused", reason: "scheduler_off" });
  });

  it("asks the service for the unit, forcing the read the poll would only run when due, and records the row apart from the polls", async () => {
    const f = feeder();
    const { job } = enqueueIngestUnitRun("nightly", "afc", AT);
    await jobQueueTick(AT, { request: f.request, notified: new Set() });
    expect(f.requests).toHaveLength(1);
    const r = f.requests[0]!;
    expect(r).toMatchObject({ kind: "unit", poll: "nightly", unit: "afc", manual: true, job_id: job.id });
    expect(r.afc_fetch).not.toBeNull();
    // Nothing else is asked for: the other units are idle in a solo run.
    expect([r.afp_uno_fetch, r.payslips, r.metlife_read, r.santander_fetch, r.lider_fetch]).toEqual([null, null, null, null, null]);
    expect(ingestRunById(r.run_id)).toMatchObject({ kind: "unit", poll: "nightly", unit: "afc", status: "requested", job_id: job.id });
    expect(listJobsByStatus("running").map((j) => j.id)).toEqual([job.id]);
  });

  it("writes off a queued unit job whose unit the poll no longer has, instead of throwing every tick", async () => {
    const f = feeder();
    const { job } = enqueueIngestUnitRun("nightly", "afc", AT);
    db.prepare(`UPDATE jobs SET payload_json = json_set(payload_json, '$.unit', 'gone') WHERE id = ?`).run(job.id);
    await jobQueueTick(AT, { request: f.request, notified: new Set() });
    expect(f.requests).toHaveLength(0);
    expect(jobById(job.id)!.status).not.toBe("queued");
    expect(messages().some((m) => m.kind === "notification" && m.title === "Unit run dropped")).toBe(true);
  });

  it("forces each due-only unit's read, and the bank's reads only for their own unit", async () => {
    const forced: [poll: "nightly" | "hourly", unit: string, pick: (r: IngestRunRequest) => unknown][] = [
      ["nightly", "afp-uno", (r) => r.afp_uno_fetch],
      ["nightly", "payslips", (r) => r.payslips],
      ["nightly", "metlife", (r) => r.metlife_read],
      ["hourly", "metlife-read", (r) => r.metlife_read],
      ["hourly", "santander", (r) => r.santander_fetch],
      ["hourly", "lider-fetch", (r) => r.lider_fetch],
      ["hourly", "santander-promos", (r) => r.santander_promos_fetch],
    ];
    for (const [poll, unit, pick] of forced) {
      clear();
      const f = feeder();
      enqueueIngestUnitRun(poll, unit, AT);
      await jobQueueTick(AT, { request: f.request, notified: new Set() });
      expect(pick(f.requests[0]!), `${poll} ${unit}`).not.toBeNull();
    }
    clear();
    const f = feeder();
    enqueueIngestUnitRun("mail", "mail", AT);
    await jobQueueTick(AT, { request: f.request, notified: new Set() });
    expect([f.requests[0]!.santander_fetch, f.requests[0]!.lider_fetch, f.requests[0]!.metlife_read, f.requests[0]!.santander_promos_fetch]).toEqual([null, null, null, null]);
  });

  it("a failed unit run is a keyless notification, a passing one a log; neither touches the polls' conditions", async () => {
    const cases: [IngestRunCompletion["steps"] & object, string][] = [
      [[{ label: "AFC (apply)", ok: false, seconds: 3, problems: ["boom"], unit: "afc" }], "notification"],
      [[{ label: "AFC (apply)", ok: true, seconds: 3, unit: "afc" }], "log"],
    ];
    for (const [steps, kind] of cases) {
      clear();
      const f = feeder();
      enqueueIngestUnitRun("nightly", "afc", AT);
      await jobQueueTick(AT, { request: f.request, notified: new Set() });
      completeIngestRun(f.requests[0]!.run_id, report({ exit_code: steps[0]!.ok ? 0 : 1, steps }));
      const written = messages();
      expect(written).toHaveLength(1);
      expect(written[0]).toMatchObject({ kind, condition_key: null });
      expect(written[0]!.title).toContain("AFC");
      expect(written.some((m) => m.condition_key === HOURLY_RUN_CONDITION_KEY || m.condition_key === NIGHTLY_RUN_CONDITION_KEY)).toBe(false);
    }
  });
});

describe("the catalog's runs of a poll", () => {
  it("lists the poll's runs and its unit runs together, newest first, and a unit run beats an older poll run", () => {
    const insert = (kind: string, poll: string | null, unit: string | null, at: string, ok: boolean) =>
      db
        .prepare(
          `INSERT INTO ingest_runs (kind, poll, unit, slot_at, status, reason, finished_at, recorded_at, steps_json, exit_code)
           VALUES (?, ?, ?, ?, ?, 'r', ?, ?, ?, 0)`
        )
        .run(kind, poll, unit, at, ok ? "done" : "failed", at, at, JSON.stringify([{ label: "AFC (apply)", ok, unit: "afc" }]));
    insert("nightly", null, null, "2099-06-10T03:00:00.000Z", false);
    insert("unit", "nightly", "afc", "2099-06-10T05:00:00.000Z", true);
    insert("unit", "hourly", "mail", "2099-06-10T06:00:00.000Z", true);
    const runs = catalogRuns("nightly");
    expect(runs.map((r) => r.kind)).toEqual(["unit", "nightly"]);
    expect(runs.every((r) => r.poll === null || r.poll === "nightly")).toBe(true);
  });
});

describe("runs and jobs stored before the mail poll took the hourly's mail units", () => {
  it("still draw: an hourly run naming mail, metlife-receipts and racional, and a finished hourly unit job for mail", () => {
    const at = "2099-06-10T07:30:00.000Z";
    const units = [
      { id: "mail", label: "Mail fetchers", stage: "start", after: [], outcome: "ran" },
      { id: "santander", label: "Santander balance poll", stage: "start", after: [], outcome: "ran" },
      { id: "metlife-receipts", label: "MetLife receipts", stage: "settle", after: ["mail"], outcome: "ran" },
      { id: "racional", label: "Racional", stage: "settle", after: ["mail"], outcome: "ran" },
    ];
    const steps = [
      { label: "Santander e-mail documents", ok: true, seconds: 3, unit: "mail" },
      { label: "Santander balance poll", ok: true, seconds: 30, unit: "santander" },
      { label: "MetLife receipts", ok: true, seconds: 4, unit: "metlife-receipts" },
      { label: "fetch Racional", ok: false, seconds: 9, unit: "racional" },
    ];
    const id = Number(
      db
        .prepare(
          `INSERT INTO ingest_runs (kind, slot_at, status, reason, finished_at, recorded_at, steps_json, units_json, exit_code, failed_steps)
           VALUES ('hourly', ?, 'failed', 'vitest-old-shape', ?, ?, ?, ?, 1, 1) RETURNING id`
        )
        .pluck()
        .get(at, at, at, JSON.stringify(steps), JSON.stringify(units))
    );
    const row = ingestRunById(id)!;
    const pipeline = buildIngestRunPipeline(row);
    expect(pipeline.units.map((u) => u.id)).toEqual(["mail", "santander", "metlife-receipts", "racional"]);
    // The catalog lists today's units only; the moved ones' history is not listed under the hourly.
    const catalog = buildIngestCatalog({ nightly: [], hourly: [row], mail: [] });
    const hourly = catalog.polls.find((p) => p.kind === "hourly")!;
    expect(hourly.units.some((u) => u.id === "mail")).toBe(false);
    expect(hourly.units.find((u) => u.id === "santander")?.last?.ok).toBe(true);

    const { job } = enqueueJob(
      { kind: "ingest.unit", dedupe_key: "ingest.unit:hourly:mail", payload: { slot: at, manual: true, poll: "hourly", unit: "mail" }, enqueued_by: "manual", reason: "r", not_before: new Date(at), stale_after: null },
      new Date(at)
    );
    expect(claimJob(job.id, "vitest-old-shape", new Date(at))).toBe(true);
    completeJob(job.id, { ok: true, result: null, error: null }, new Date(at));
    const view = buildJobQueuePayload(new Date(at));
    expect(view.recent.some((j) => j.id === job.id)).toBe(true);
  });
});

describe("jobs stored by a newer version, naming a unit this version does not know (read after a rollback)", () => {
  const UNIT = "vitest-newer-unit";
  const previousFlag = process.env.INGEST_SCHEDULER_ENABLED;
  let server: Server;
  let base: string;
  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    registerSyncRoutes(app);
    server = await new Promise<Server>((resolve) => {
      const started: Server = app.listen(0, "127.0.0.1", () => resolve(started));
    });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    process.env.INGEST_SCHEDULER_ENABLED = "1";
  });
  afterAll(async () => {
    if (previousFlag === undefined) delete process.env.INGEST_SCHEDULER_ENABLED;
    else process.env.INGEST_SCHEDULER_ENABLED = previousFlag;
    await new Promise((resolve) => server.close(resolve));
  });

  async function send(method: string, path: string, body?: unknown): Promise<{ status: number; json: unknown }> {
    const res = await fetch(`${base}${path}`, {
      method,
      ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
    });
    return { status: res.status, json: await res.json() };
  }

  function storedJob(ok: boolean, poll = "nightly"): number {
    const { job } = enqueueJob(
      { kind: "ingest.unit", dedupe_key: `ingest.unit:${poll}:${UNIT}:${ok}`, payload: { slot: AT.toISOString(), manual: true, poll, unit: UNIT }, enqueued_by: "manual", reason: "r", not_before: AT, stale_after: null },
      AT
    );
    expect(claimJob(job.id, "vitest-newer", AT)).toBe(true);
    completeJob(job.id, { ok, result: null, error: ok ? null : "boom" }, AT);
    return job.id;
  }

  it("lists a finished and a failed one by their stored id, marked, and neither queues nor retries the unit", async () => {
    const done = storedJob(true);
    const failed = storedJob(false);
    const listed = { subject: UNIT, unit_unknown: true };

    const jobs = await send("GET", "/api/import-sync/jobs");
    expect(jobs.status).toBe(200);
    const recent = (jobs.json as JobQueueResponse).recent;
    expect(recent.find((j) => j.id === done)).toMatchObject({ ...listed, status: "done", can_retry: false });
    expect(recent.find((j) => j.id === failed)).toMatchObject({ ...listed, status: "failed", can_retry: false });

    const feed = await send("GET", "/api/activity/feed");
    expect(feed.status).toBe(200);
    const lines = (feed.json as ActivityFeedResponse).lines;
    for (const id of [done, failed]) expect(lines.find((l) => l.kind === "job" && l.job_id === id)).toMatchObject(listed);

    expect(() => enqueueIngestUnitRun("nightly", UNIT, AT)).toThrow(`No unit ${UNIT} in the nightly poll`);
    expect((await send("POST", "/api/import-sync/ingest-units", { poll: "nightly", unit: UNIT })).status).toBe(400);
    expect((await send("POST", `/api/import-sync/jobs/${failed}/retry`)).status).toBe(409);
    expect(listJobsByStatus("queued")).toEqual([]);
  });

  it("lists one of a poll this version does not know the same way, and refuses its retry", async () => {
    const failed = storedJob(false, "vitest-newer-poll");
    const jobs = await send("GET", "/api/import-sync/jobs");
    expect(jobs.status).toBe(200);
    expect((jobs.json as JobQueueResponse).recent.find((j) => j.id === failed)).toMatchObject({ subject: UNIT, unit_unknown: true, can_retry: false });
    const feed = await send("GET", "/api/activity/feed");
    expect(feed.status).toBe(200);
    expect((feed.json as ActivityFeedResponse).lines.find((l) => l.kind === "job" && l.job_id === failed)).toMatchObject({ subject: UNIT, unit_unknown: true });
    expect((await send("POST", `/api/import-sync/jobs/${failed}/retry`)).status).toBe(409);
    expect(listJobsByStatus("queued")).toEqual([]);
  });

  // Its rules throw on the key; the worker counts that as a failed attempt of the one condition, at most three (`picker.ts`).
  it("lists an open condition of such a unit in «Needs attention», and the triage pick reads past it", async () => {
    const key = `ingest-unit:nightly:${UNIT}`;
    insertAppMessage("notification", "vitest newer unit", "x", { conditionKey: key });
    const attention = await send("GET", "/api/messages/attention");
    expect(attention.status).toBe(200);
    expect((attention.json as AppMessagesAttentionResponse).open.some((c) => c.message.condition_key === key)).toBe(true);
    expect(loadPickInputs(AT).open.find((c) => c.key === key)?.tier).toBe("rules");
  });

  it("opens the pipeline of such a unit's run from its own stored shape, and the catalog leaves it out", async () => {
    const units = [{ id: UNIT, label: "Newer unit", stage: "start", after: [], outcome: "ran" }];
    const steps = [{ label: "Newer step", ok: true, seconds: 1, unit: UNIT }];
    const { id } = db
      .prepare(
        `INSERT INTO ingest_runs (kind, poll, unit, slot_at, status, reason, finished_at, recorded_at, steps_json, units_json, exit_code, failed_steps)
         VALUES ('unit', 'nightly', ?, ?, 'done', 'vitest', ?, ?, ?, ?, 0, 0) RETURNING id`
      )
      .get(UNIT, AT.toISOString(), AT.toISOString(), AT.toISOString(), JSON.stringify(steps), JSON.stringify(units)) as { id: number };
    expect((await send("GET", `/api/import-sync/ingest-runs/${id}/pipeline`)).status).toBe(200);
    expect((await send("GET", "/api/import-sync/ingest-runs")).status).toBe(200);
    const catalog = await send("GET", "/api/import-sync/ingest-catalog");
    expect(catalog.status).toBe(200);
    expect(JSON.stringify(catalog.json)).not.toContain(UNIT);
  });
});

describe("the goals' read the server asked for", () => {
  let filesDir = "";
  let switches: { source: string; enabled: number; reported_at: string }[] = [];
  const allOn = Object.fromEntries(SOURCE_IDS.map((s) => [s, true])) as IngestRunCompletion["source_switches"];
  const streak = () => (db.prepare(`SELECT failures, last_error FROM sync_source_failure_streaks WHERE source = 'fintual'`).get() as { failures: number; last_error: string } | undefined) ?? null;
  const forget = () => db.prepare(`DELETE FROM sync_source_failure_streaks WHERE source = 'fintual'`).run();
  beforeEach(() => {
    switches = db.prepare(`SELECT source, enabled, reported_at FROM source_switches`).all() as typeof switches;
    // No state: the goals were never read, so the source is stale.
    filesDir = fs.mkdtempSync(path.join(os.tmpdir(), "nw-goals-run-"));
    vi.stubEnv("NW_TRACKER_SYNC_FILES_DIR", filesDir);
    vi.stubEnv("INGEST_SCHEDULER_ENABLED", "1");
    vi.useFakeTimers({ toFake: ["Date"], now: EVENING });
    forget();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    fs.rmSync(filesDir, { recursive: true, force: true });
    forget();
    db.prepare(`DELETE FROM source_switches`).run();
    const insert = db.prepare(`INSERT INTO source_switches (source, enabled, reported_at) VALUES (?, ?, ?)`);
    for (const s of switches) insert.run(s.source, s.enabled, s.reported_at);
  });
  /** 20:00 Chile of a Wednesday. */
  const EVENING = new Date("2099-06-11T00:00:00Z");

  async function asked(): Promise<IngestRunRequest> {
    const f = feeder();
    expect(requestFintualGoalsRead(EVENING, false).asked).toBe(true);
    await jobQueueTick(EVENING, { request: f.request, notified: new Set() });
    return f.requests[0]!;
  }
  type Step = NonNullable<IngestRunCompletion["steps"]>[number];
  const goalsStep = (over: Partial<Step>): Step => ({ label: FINTUAL_GOALS_STEP_LABEL, ok: false, seconds: 3, unit: "fintual-goals", failure: "log", ...over });
  const finish = (r: IngestRunRequest, steps: Step[], exit_code = steps.every((s) => s.ok) ? 0 : 1) =>
    completeIngestRun(r.run_id, report({ exit_code, steps, source_switches: allOn }));

  it("runs the unit with the preventive guards, and writes no message of its own", async () => {
    const r = await asked();
    expect(r).toMatchObject({ kind: "unit", poll: "nightly", unit: "fintual-goals" });
    expect(r.manual).toBeUndefined();
    finish(r, [{ label: FINTUAL_GOALS_STEP_LABEL, ok: true, seconds: 3, unit: "fintual-goals" }]);
    expect([messages(), streak()]).toEqual([[], null]);
  });

  it("failed, is a failed attempt of the sync's source; one that needs a sign-in opens that condition once", async () => {
    finish(await asked(), [goalsStep({ problems: ["HTTP 503"] })]);
    expect([messages(), streak()]).toEqual([[], { failures: 1, last_error: "HTTP 503" }]);
    clear();
    finish(await asked(), [goalsStep({ problems: ["ended"], failure_class: { class: "needs_owner", kind: "not_set_up" } })]);
    expect(messages()).toMatchObject([{ kind: "notification", condition_key: "fintual-login" }]);
    expect(streak()?.failures).toBe(2);
  });

  it("asked of an ingest that does not know the unit, is a failed attempt too", async () => {
    // What the ingest of before the unit answers: its runner refuses the unit's name.
    finish(await asked(), [{ label: "runner crashed", ok: false, seconds: 0 }], 70);
    expect(messages()).toEqual([]);
    expect(streak()?.last_error).toContain("the goals were not read");
  });

  it("asked again while it waits or runs, is the same job, and a person's stays theirs", async () => {
    const f = feeder();
    const { job } = enqueueIngestUnitRun("nightly", "fintual-goals", EVENING);
    expect(requestFintualGoalsRead(EVENING, false)).toEqual({ asked: true, message: `the goals' read is queued already as job ${job.id}` });
    await jobQueueTick(EVENING, { request: f.request, notified: new Set() });
    expect(f.requests).toMatchObject([{ unit: "fintual-goals", manual: true, job_id: job.id }]);
    expect(requestFintualGoalsRead(EVENING, false)).toEqual({ asked: true, message: `the goals' read is running already as job ${job.id}` });
    expect(listJobsByStatus("queued")).toEqual([]);
  });
});
