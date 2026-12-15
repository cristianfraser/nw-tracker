import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { IngestRunCompletion, IngestRunRequest } from "nw-tracker-contracts";
import { insertAppMessage } from "./appMessages.js";
import { HOURLY_RUN_CONDITION_KEY, NIGHTLY_RUN_CONDITION_KEY } from "./dailyRunLog.js";
import { db } from "./db.js";
import { enqueueIngestUnitRun, startManualIngestUnitRun, type FeederAnswer } from "./ingestRunScheduler.js";
import { catalogRuns } from "./ingestCatalog.js";
import { completeIngestRun, ingestRunById, unitRunsCoverLatestNightlyFailure } from "./ingestRuns.js";
import { jobById, listJobsByStatus } from "./jobQueue.js";
import { jobQueueTick } from "./jobQueueExecutor.js";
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
    expect(enqueueIngestUnitRun("hourly", "mail", AT).job.id).not.toBe(a.job.id);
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
    enqueueIngestUnitRun("hourly", "mail", AT);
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

describe("a unit run and the open «Daily poll failed»", () => {
  function nightly(failed: string[], recordedAt = "2099-06-10T03:00:00.000Z", status: "failed" | "lost" = "failed") {
    const steps = [...failed.map((label) => ({ label, ok: false })), { label: "fine step", ok: true }];
    db.prepare(
      `INSERT INTO ingest_runs (kind, slot_at, status, reason, finished_at, recorded_at, steps_json, exit_code) VALUES ('nightly', ?, ?, 'slot', ?, ?, ?, 1)`
    ).run(recordedAt, status, recordedAt, recordedAt, status === "lost" ? null : JSON.stringify(steps));
  }
  function unitRun(steps: { label: string; ok: boolean }[], recordedAt: string, poll = "nightly") {
    db.prepare(
      `INSERT INTO ingest_runs (kind, poll, unit, slot_at, status, reason, finished_at, recorded_at, steps_json, exit_code)
       VALUES ('unit', ?, 'afc', ?, 'done', 'hand', ?, ?, ?, 0)`
    ).run(poll, recordedAt, recordedAt, recordedAt, JSON.stringify(steps));
  }

  it("covers the failure only once every failed step has passed in a later unit run", () => {
    nightly(["AFC (apply)", "AFP UNO (apply)"]);
    expect(unitRunsCoverLatestNightlyFailure()).toBe(false);
    unitRun([{ label: "AFC (apply)", ok: true }], "2099-06-10T04:00:00.000Z");
    expect(unitRunsCoverLatestNightlyFailure()).toBe(false);
    unitRun([{ label: "AFP UNO (apply)", ok: true }], "2099-06-10T05:00:00.000Z");
    expect(unitRunsCoverLatestNightlyFailure()).toBe(true);
    // The newest record of a label decides: a later failure of it uncovers the nightly.
    unitRun([{ label: "AFC (apply)", ok: false }], "2099-06-10T06:00:00.000Z");
    expect(unitRunsCoverLatestNightlyFailure()).toBe(false);
  });

  it("ignores unit runs before the nightly, of the hourly poll, and a lost nightly's synthetic failure", () => {
    nightly(["AFC (apply)"]);
    unitRun([{ label: "AFC (apply)", ok: true }], "2099-06-10T02:00:00.000Z");
    unitRun([{ label: "AFC (apply)", ok: true }], "2099-06-10T04:00:00.000Z", "hourly");
    expect(unitRunsCoverLatestNightlyFailure()).toBe(false);
    clear();
    nightly([], "2099-06-10T03:00:00.000Z", "lost");
    unitRun([{ label: "AFC (apply)", ok: true }], "2099-06-10T04:00:00.000Z");
    expect(unitRunsCoverLatestNightlyFailure()).toBe(false);
  });

  it("resolves the open failure when the unit run that completes the cover passes", async () => {
    // A nightly recorded before the unit run (which is recorded now).
    nightly(["AFC (apply)"], "2020-01-01T03:00:00.000Z");
    insertAppMessage("notification", "Daily poll failed", "AFC failed", { conditionKey: NIGHTLY_RUN_CONDITION_KEY });
    const f = feeder();
    enqueueIngestUnitRun("nightly", "afc", AT);
    await jobQueueTick(AT, { request: f.request, notified: new Set() });
    completeIngestRun(f.requests[0]!.run_id, report());
    const open = db.prepare(`SELECT resolved_at FROM app_messages WHERE condition_key = ? AND id > ?`).get(NIGHTLY_RUN_CONDITION_KEY, messageIdFloor) as { resolved_at: string | null };
    expect(open.resolved_at).not.toBeNull();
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
