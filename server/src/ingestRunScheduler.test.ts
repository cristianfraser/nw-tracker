import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import express from "express";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  SOURCE_IDS,
  createIngestClient,
  type SourceSwitches,
  type IngestRunCompletion,
  type IngestRunKind,
  type IngestRunRequest,
} from "nw-tracker-contracts";
import { db } from "./db.js";
import {
  INGEST_UNREACHABLE_CONDITION_KEY,
  INGEST_UNREACHABLE_TITLE,
  MANUAL_RUN_REASON,
  SCHEDULER_ENQUEUED_BY,
  enqueueIngestRun,
  ingestSchedulerTick,
  requestFeederRun,
  startManualIngestRun,
  type FeederAnswer,
} from "./ingestRunScheduler.js";
import { requestSourceSwitches } from "./ingestFeeder.js";
import { storeReportedSourceSwitches } from "./sourceSwitches.js";
import { buildIngestRunPipeline } from "./ingestRunPipeline.js";
import { completeIngestRun, ingestRunById, listRecentIngestRuns, markIngestRunRequested } from "./ingestRuns.js";
import { claimJob, heartbeatJob, jobById, listJobsByStatus } from "./jobQueue.js";
import { jobQueueTick, type JobQueueTickContext } from "./jobQueueExecutor.js";
import { registerIngestRoutes } from "./routes/ingest.js";
import { registerJobRoutes } from "./routes/jobs.js";
import { clearJobs, setPersonJobHistoryAside } from "./test/jobQueueTestUtils.js";

// This file empties the queue and the run table around every test.
setPersonJobHistoryAside();

/**
 * Far-future clock: every daily run the test DB already holds is long before these slots, so
 * only the rows written here decide. 2099-06-10 is winter in Chile (UTC−4): 22:30 = 02:30Z.
 */
const NIGHTLY = new Date("2099-06-11T02:30:00Z");

type Call = {
  runId: number;
  jobId: number | null;
  kind: IngestRunKind;
  reason: string;
  santanderFetch: IngestRunRequest["santander_fetch"];
  liderFetch: IngestRunRequest["lider_fetch"];
  manual: IngestRunRequest["manual"];
  santanderSkip?: string;
};

/** A stand-in ingest service; `answer` can be changed between steps. */
function fakeFeeder(answer: FeederAnswer) {
  const calls: Call[] = [];
  const requests: IngestRunRequest[] = [];
  const feeder = {
    answer,
    calls,
    /** Each request whole, for what `calls` leaves out. */
    requests,
    request: async (r: IngestRunRequest): Promise<FeederAnswer> => {
      requests.push(r);
      calls.push({
        runId: r.run_id,
        jobId: r.job_id,
        kind: r.kind,
        reason: r.reason,
        santanderFetch: r.santander_fetch,
        liderFetch: r.lider_fetch,
        manual: r.manual,
        ...(r.santander_skip ? { santanderSkip: r.santander_skip } : {}),
      });
      return feeder.answer;
    },
  };
  return feeder;
}

/** What the executor keeps between its ticks (the badged slots, the unanswered dispatches in a row). */
type DispatchState = Omit<JobQueueTickContext, "request">;

/** What the server does every 30 s: the scheduler queues what is due, the executor starts what may start. */
async function step(at: string, feeder: ReturnType<typeof fakeFeeder>, state: DispatchState = { notified: new Set() }) {
  const now = new Date(at);
  const tick = ingestSchedulerTick(now);
  const ctx: JobQueueTickContext = { ...state, request: feeder.request };
  await jobQueueTick(now, ctx);
  state.unreachableInARow = ctx.unreachableInARow;
  return tick;
}

/** The ingest run the service was last asked for. */
function lastRunId(feeder: ReturnType<typeof fakeFeeder>): number {
  const call = feeder.calls.at(-1);
  if (!call) throw new Error("the service was never asked");
  return call.runId;
}

const STATE = {
  last_attempt_at: null,
  last_success_at: null,
  login_latched: false,
};

/** A report as the runner sends it. */
function report(over: Partial<IngestRunCompletion> = {}): IngestRunCompletion {
  return {
    started_at: "2099-06-11T02:30:11.000Z",
    finished_at: "2099-06-11T02:42:00.000Z",
    exit_code: 0,
    steps: [{ label: "fetch Santander", ok: true, seconds: 400 }],
    dry_run: false,
    activity: false,
    santander: { mode: "nightly", outcome: "ok", note: null },
    santander_state: STATE,
    lider: null,
    lider_state: null,
    ...over,
  };
}

/** Run messages this file writes — removed afterwards, whatever the test DB held before. */
let messageIdFloor = 0;

function clear() {
  clearJobs();
  db.prepare(`DELETE FROM ingest_runs`).run();
  db.prepare(`DELETE FROM app_messages WHERE title = ? OR id > ?`).run(INGEST_UNREACHABLE_TITLE, messageIdFloor);
}

function runMessages(): { kind: string; title: string; body: string }[] {
  return db
    .prepare(`SELECT kind, title, body FROM app_messages WHERE id > ? ORDER BY id`)
    .all(messageIdFloor) as { kind: string; title: string; body: string }[];
}

describe("scheduler + executor", () => {
  beforeEach(() => {
    messageIdFloor = (db.prepare(`SELECT COALESCE(MAX(id), 0) AS m FROM app_messages`).get() as { m: number }).m;
    clear();
  });
  afterEach(() => {
    clear();
    db.prepare(`DELETE FROM source_switches`).run();
  });

  it("queues the nightly in its slot's place and starts it; the next hour's poll waits for it instead of being dropped", async () => {
    const feeder = fakeFeeder({ status: "accepted" });
    const first = await step("2099-06-11T02:30:10Z", feeder);
    expect(first.decision).toMatchObject({ action: "request", kind: "nightly", slot: NIGHTLY });
    expect(feeder.calls).toEqual([{ runId: expect.any(Number), jobId: first.job_id, kind: "nightly", reason: "22:30 slot, on time", santanderFetch: null, liderFetch: null }]);
    const runId = lastRunId(feeder);
    expect(ingestRunById(runId)).toMatchObject({ status: "requested", slot_at: NIGHTLY.toISOString(), job_id: first.job_id });
    expect(jobById(first.job_id!)).toMatchObject({ status: "running", worker: "ingest-service" });

    // The slot is the nightly's: no hourly poll for it.
    expect((await step("2099-06-11T02:30:40Z", feeder)).decision).toEqual({ action: "idle" });
    // The service heartbeats past the next slot: that hour's poll is queued and waits for the ingest service.
    for (let t = Date.parse("2099-06-11T02:31:00Z"); t <= Date.parse("2099-06-11T03:31:00Z"); t += 60_000) heartbeatJob(first.job_id!, new Date(t));
    const second = await step("2099-06-11T03:30:05Z", feeder);
    expect(second.decision).toMatchObject({ action: "request", kind: "hourly" });
    expect(jobById(second.job_id!)).toMatchObject({ status: "queued" });
    expect(feeder.calls).toHaveLength(1);

    // The nightly reports; the waiting hourly starts.
    completeIngestRun(runId, report());
    expect(jobById(first.job_id!)).toMatchObject({ status: "done" });
    await step("2099-06-11T03:32:30Z", feeder);
    expect(feeder.calls.at(-1)).toMatchObject({ kind: "hourly", jobId: second.job_id });
  });

  it("an hourly queued past the next slot is absorbed by it: one run, the newer slot", async () => {
    const feeder = fakeFeeder({ status: "accepted" });
    const nightly = await step("2099-06-11T02:30:10Z", feeder);
    // The nightly keeps heartbeating, every minute, past the next two slots.
    const beatUntil = (iso: string) => {
      for (let t = Date.parse("2099-06-11T02:31:00Z"); t <= Date.parse(iso); t += 60_000) expect(heartbeatJob(nightly.job_id!, new Date(t))).toBe(true);
    };
    beatUntil("2099-06-11T03:30:00Z");
    const h1 = await step("2099-06-11T03:30:05Z", feeder);
    beatUntil("2099-06-11T04:34:00Z");
    const h2 = await step("2099-06-11T04:30:05Z", feeder);
    expect(h2.job_id).toBe(h1.job_id);
    expect(listJobsByStatus("queued")).toHaveLength(1);
    expect(JSON.parse(jobById(h1.job_id!)!.payload_json)).toEqual({ slot: "2099-06-11T04:30:00.000Z" });
    completeIngestRun(lastRunId(feeder), report({ finished_at: "2099-06-11T04:35:00.000Z" }));
    await step("2099-06-11T04:35:30Z", feeder);
    expect(feeder.calls.map((c) => c.kind)).toEqual(["nightly", "hourly"]);
    expect(ingestRunById(lastRunId(feeder))).toMatchObject({ slot_at: "2099-06-11T04:30:00.000Z" });
  });

  it("keeps a nightly the service did not take queued, retrying the same run id, badging an outage once", async () => {
    const feeder = fakeFeeder({ status: "unreachable", detail: "fetch failed — connect ECONNREFUSED" });
    const notified: DispatchState = { notified: new Set() };
    const a = await step("2099-06-11T02:30:10Z", feeder, notified);
    // One unanswered request is not an outage yet (a timeout right after a wake): no badge.
    expect(db.prepare(`SELECT kind FROM app_messages WHERE title = ?`).all(INGEST_UNREACHABLE_TITLE)).toEqual([]);
    expect(jobById(a.job_id!)).toMatchObject({ status: "queued", error: expect.stringMatching(/ECONNREFUSED/) });
    const runId = lastRunId(feeder);
    expect(ingestRunById(runId)).toMatchObject({ status: "not_started" });
    // Not offered again before the retry delay.
    await step("2099-06-11T02:30:20Z", feeder, notified);
    const nightlyCalls = () => feeder.calls.filter((c) => c.kind === "nightly").map((c) => c.runId);
    expect(nightlyCalls()).toEqual([runId]);
    await step("2099-06-11T02:30:45Z", feeder, notified);
    expect(nightlyCalls()).toEqual([runId, runId]);
    expect(db.prepare(`SELECT kind FROM app_messages WHERE title = ?`).all(INGEST_UNREACHABLE_TITLE)).toEqual([{ kind: "notification" }]);

    expect(
      db.prepare(`SELECT condition_key, resolved_at FROM app_messages WHERE title = ?`).all(INGEST_UNREACHABLE_TITLE)
    ).toEqual([{ condition_key: INGEST_UNREACHABLE_CONDITION_KEY, resolved_at: null }]);

    feeder.answer = { status: "accepted" };
    await step("2099-06-11T02:31:20Z", feeder, notified);
    // The service answered again: the outage's notification is resolved.
    expect(
      (db.prepare(`SELECT resolved_at FROM app_messages WHERE title = ?`).get(INGEST_UNREACHABLE_TITLE) as { resolved_at: string | null })
        .resolved_at
    ).not.toBeNull();
    expect(nightlyCalls().at(-1)).toBe(runId);
    expect(ingestRunById(runId)).toMatchObject({ status: "requested", error: null });
    expect(jobById(a.job_id!)).toMatchObject({ status: "running" });
  });

  it("raises the outage once three dispatches of any kind in a row went unanswered; a busy answer resolves it", async () => {
    db.prepare(`INSERT INTO ingest_runs (kind, slot_at, status, reason) VALUES ('nightly', ?, 'done', 'test')`).run(NIGHTLY.toISOString());
    const feeder = fakeFeeder({ status: "unreachable", detail: "fetch failed — connect ECONNREFUSED" });
    const state: DispatchState = { notified: new Set() };
    const open = () =>
      db
        .prepare(`SELECT condition_key FROM app_messages WHERE title = ? AND resolved_at IS NULL`)
        .all(INGEST_UNREACHABLE_TITLE) as { condition_key: string }[];
    await step("2099-06-11T03:30:05Z", feeder, state);
    await step("2099-06-11T03:30:40Z", feeder, state);
    expect(feeder.calls.map((c) => c.kind)).toEqual(["hourly", "hourly"]);
    expect(open()).toEqual([]);
    await step("2099-06-11T03:31:15Z", feeder, state);
    expect(open()).toEqual([{ condition_key: INGEST_UNREACHABLE_CONDITION_KEY }]);
    // Still down: no second notification while it is open.
    await step("2099-06-11T03:31:50Z", feeder, state);
    expect(open()).toHaveLength(1);
    // The service answers, busy: an answer all the same.
    feeder.answer = { status: "busy", detail: "running a outside run" };
    await step("2099-06-11T03:32:25Z", feeder, state);
    expect(open()).toEqual([]);
    expect(state.unreachableInARow).toBe(0);
  });

  it("keeps an hourly the service is busy for queued until it can start (no longer given up)", async () => {
    db.prepare(`INSERT INTO ingest_runs (kind, slot_at, status, reason) VALUES ('nightly', ?, 'done', 'test')`).run(NIGHTLY.toISOString());
    const feeder = fakeFeeder({ status: "busy", detail: "running a outside run" });
    const hourly = await step("2099-06-11T03:30:05Z", feeder);
    expect(jobById(hourly.job_id!)).toMatchObject({ status: "queued" });
    feeder.answer = { status: "accepted" };
    await step("2099-06-11T03:40:00Z", feeder);
    expect(jobById(hourly.job_id!)).toMatchObject({ status: "running" });
    expect(feeder.calls).toHaveLength(2);
  });

  it("writes off a run whose service stopped heartbeating, as a failed run, and frees the queue", async () => {
    const feeder = fakeFeeder({ status: "accepted" });
    const first = await step("2099-06-11T02:30:10Z", feeder);
    const runId = lastRunId(feeder);
    heartbeatJob(first.job_id!, new Date("2099-06-11T02:31:00Z"));
    await step("2099-06-11T02:35:30Z", feeder);
    expect(jobById(first.job_id!)!.status).toBe("running");
    await step("2099-06-11T02:36:30Z", feeder);
    expect(jobById(first.job_id!)).toMatchObject({ status: "lost", error: expect.stringMatching(/no heartbeat from ingest-service for 5 min/) });
    expect(ingestRunById(runId)).toMatchObject({ status: "lost" });
    expect(runMessages()).toEqual([
      expect.objectContaining({ kind: "notification", title: "Sources poll (full) failed", body: expect.stringMatching(/no heartbeat/) }),
    ]);
    // Its slot had no hourly poll; the queue is free for the next one.
    expect(feeder.calls.map((c) => c.kind)).toEqual(["nightly"]);
    expect(listJobsByStatus("queued")).toEqual([]);
    // A late report of the lost run is still recorded.
    completeIngestRun(runId, report());
    expect(jobById(first.job_id!)!.status).toBe("done");
  });

  it("supersedes a queued nightly a run started by hand already covered", async () => {
    const feeder = fakeFeeder({ status: "busy", detail: "running a outside run" });
    const queued = await step("2099-06-11T02:30:10Z", feeder);
    expect(jobById(queued.job_id!)).toMatchObject({ status: "queued" });
    // A nightly run started by hand just before the slot is recorded after it.
    db.prepare(
      `INSERT INTO ingest_runs (kind, slot_at, status, reason, steps_json, dry_run, recorded_at)
       VALUES ('nightly', '2099-06-11T02:25:00.000Z', 'done', 'manual', '[{"label":"fetch Santander","ok":true}]', 0, '2099-06-11T02:40:00.000Z')`
    ).run();
    feeder.answer = { status: "accepted" };
    await step("2099-06-11T02:41:00Z", feeder);
    expect(jobById(queued.job_id!)).toMatchObject({ status: "superseded", error: expect.stringMatching(/after the slot/) });
    expect(listRecentIngestRuns().find((r) => r.kind === "nightly")).toMatchObject({ status: "skipped", job_id: queued.job_id });
    expect(feeder.calls.filter((c) => c.kind === "nightly")).toHaveLength(1);
  });

  it("asks each hourly poll for a balance poll, but not right behind the nightly's own login", async () => {
    const ok = fakeFeeder({ status: "accepted" });
    // The machine woke late: the 22:30 nightly runs at 23:20 Chile and logs in.
    await step("2099-06-11T03:20:10Z", ok);
    expect(ok.calls.at(-1)).toMatchObject({ kind: "nightly" });
    const bankFacts = { ...STATE, last_attempt_at: "2099-06-11T03:20:15.000Z", last_success_at: "2099-06-11T03:21:00.000Z" };
    completeIngestRun(lastRunId(ok), report({ santander_state: bankFacts }));
    // The 23:30 poll: the bank was tried 10 min ago.
    await step("2099-06-11T03:30:05Z", ok);
    expect(ok.calls.at(-1)).toMatchObject({ kind: "hourly", santanderFetch: null, santanderSkip: "the bank was tried 10 min ago (gap 35 min)" });
    completeIngestRun(lastRunId(ok), report({ santander: null, santander_state: bankFacts }));
    await step("2099-06-11T04:30:05Z", ok);
    expect(ok.calls.at(-1)).toMatchObject({ kind: "hourly", santanderFetch: { mode: "balance-poll" } });
    expect(ok.calls.at(-1)!.santanderSkip).toBeUndefined();
    expect(ingestRunById(lastRunId(ok))).toMatchObject({ santander_request: "balance-poll" });
  });

  it("asks for no read of a source the installation reported as switched off, and says why", async () => {
    const ok = fakeFeeder({ status: "accepted" });
    await step("2099-06-11T03:20:10Z", ok);
    completeIngestRun(lastRunId(ok), report());
    await step("2099-06-11T04:30:05Z", ok);
    expect(ok.calls.at(-1)).toMatchObject({ kind: "hourly", santanderFetch: { mode: "balance-poll" } });
    const switches = Object.fromEntries(SOURCE_IDS.map((s) => [s, s !== "santander" && s !== "lider"])) as SourceSwitches;
    completeIngestRun(lastRunId(ok), report({ source_switches: switches }));
    await step("2099-06-11T05:30:05Z", ok);
    expect(ok.calls.at(-1)).toMatchObject({ kind: "hourly", santanderFetch: null, liderFetch: null, santanderSkip: "santander is switched off in the setup" });
    // The next report states no switches (the setup file is gone): everything is asked for again.
    completeIngestRun(lastRunId(ok), report());
    await step("2099-06-11T06:30:05Z", ok);
    expect(ok.calls.at(-1)).toMatchObject({ kind: "hourly", santanderFetch: { mode: "balance-poll" } });
  });

  it("asks by the switches the setup file has as the run starts, not by the last report's; an unanswered question leaves those", async () => {
    const ok = fakeFeeder({ status: "accepted" });
    const allBut = (...off: string[]) => Object.fromEntries(SOURCE_IDS.map((s) => [s, !off.includes(s)])) as SourceSwitches;
    const file = (switches: SourceSwitches | null): DispatchState => ({
      notified: new Set(),
      switches: async () => {
        if (switches === null) throw new Error("fetch failed");
        return { source_switches: switches };
      },
    });
    // A full run too: it reads the AFP only when it is asked to.
    storeReportedSourceSwitches(allBut("santander", "afp-uno"), new Date("2099-06-10T20:00:00Z"));
    await step("2099-06-11T03:20:10Z", ok, file(allBut("santander")));
    expect(ok.requests.at(-1)).toMatchObject({ kind: "nightly", afp_uno_fetch: { reason: expect.any(String) as string } });
    completeIngestRun(lastRunId(ok), report({ source_switches: allBut("santander") }));
    // Switched on in the wizard since that report.
    await step("2099-06-11T04:30:05Z", ok, file(allBut()));
    expect(ok.calls.at(-1)).toMatchObject({ kind: "hourly", santanderFetch: { mode: "balance-poll" } });
    // Switched off since the next one.
    completeIngestRun(lastRunId(ok), report({ source_switches: allBut() }));
    await step("2099-06-11T05:30:05Z", ok, file(allBut("santander")));
    expect(ok.calls.at(-1)).toMatchObject({ kind: "hourly", santanderFetch: null, santanderSkip: "santander is switched off in the setup" });
    completeIngestRun(lastRunId(ok), report({ source_switches: allBut("santander") }));
    await step("2099-06-11T06:30:05Z", ok, file(null));
    expect(ok.calls.at(-1)).toMatchObject({ kind: "hourly", santanderFetch: null });
  });

  it("asks each hourly poll for a Lider BCI read from the feeder's facts, never while a latch stands", async () => {
    const ok = fakeFeeder({ status: "accepted" });
    await step("2099-06-11T02:30:10Z", ok);
    expect(ok.calls.at(-1)).toMatchObject({ kind: "nightly", liderFetch: null });
    // A long nightly: its Lider read at 23:10 Chile.
    const liderFacts = { last_attempt_at: "2099-06-11T03:10:00.000Z", last_success_at: "2099-06-11T03:10:00.000Z", latched: null };
    completeIngestRun(lastRunId(ok), report({ lider: { mode: "nightly", outcome: "ok", note: null }, lider_state: liderFacts }));
    expect(ingestRunById(lastRunId(ok))).toMatchObject({ lider_outcome: "ok", lider_state_json: JSON.stringify(liderFacts) });
    // Tried 20 min ago by the nightly: this poll does not ask.
    await step("2099-06-11T03:30:05Z", ok);
    expect(ok.calls.at(-1)).toMatchObject({ kind: "hourly", liderFetch: null });
    completeIngestRun(lastRunId(ok), report({ santander: null, lider_state: { ...liderFacts, latched: "login_rejected" } }));
    await step("2099-06-11T04:30:05Z", ok);
    expect(ok.calls.at(-1)).toMatchObject({ kind: "hourly", liderFetch: null });
    completeIngestRun(lastRunId(ok), report({ santander: null, lider_state: liderFacts }));
    await step("2099-06-11T05:30:05Z", ok);
    expect(ok.calls.at(-1)).toMatchObject({ kind: "hourly", liderFetch: { reason: expect.any(String) } });
    expect(ingestRunById(lastRunId(ok))).toMatchObject({ lider_request: "poll" });
    // A feeder report with no Lider facts leaves the latest ones standing.
    completeIngestRun(lastRunId(ok), report({ santander: null, lider: { mode: "poll", outcome: "vetoed", note: "x" }, lider_state: null }));
    expect(ingestRunById(lastRunId(ok))).toMatchObject({ lider_outcome: "vetoed", lider_state_json: null });
  });
});

describe("startManualIngestRun", () => {
  const AT = new Date("2099-06-10T18:40:00Z");

  beforeEach(() => {
    messageIdFloor = (db.prepare(`SELECT COALESCE(MAX(id), 0) AS m FROM app_messages`).get() as { m: number }).m;
    clear();
  });
  afterEach(clear);

  it("refuses on an instance whose scheduler is off, queuing nothing", () => {
    expect(startManualIngestRun("hourly", AT, false)).toMatchObject({ status: "refused", reason: "scheduler_off" });
    expect(listJobsByStatus("queued")).toEqual([]);
  });

  it("queues a run that starts now and answers its hour's slot", async () => {
    db.prepare(`INSERT INTO ingest_runs (kind, slot_at, status, reason) VALUES ('nightly', ?, 'done', 'test')`).run("2099-06-10T02:30:00.000Z");
    db.prepare(`INSERT INTO ingest_runs (kind, slot_at, status, reason) VALUES ('hourly', ?, 'done', 'test')`).run("2099-06-10T17:30:00.000Z");
    const feeder = fakeFeeder({ status: "accepted" });
    const out = startManualIngestRun("hourly", AT, true);
    expect(out).toMatchObject({ status: "queued", coalesced: false });
    await jobQueueTick(AT, { request: feeder.request, notified: new Set() });
    expect(feeder.calls).toEqual([{ runId: expect.any(Number), jobId: (out as { job_id: number }).job_id, kind: "hourly", reason: MANUAL_RUN_REASON, santanderFetch: { mode: "balance-poll", reason: expect.any(String) }, liderFetch: { reason: expect.any(String) }, manual: true }]);
    const runId = lastRunId(feeder);
    expect(ingestRunById(runId)).toMatchObject({ kind: "hourly", status: "requested", slot_at: AT.toISOString() });

    // A second click while it runs queues behind it; the 18:30 slot it ran in is answered.
    expect(startManualIngestRun("nightly", AT, true)).toMatchObject({ status: "queued" });
    expect(ingestSchedulerTick(new Date("2099-06-10T18:41:00Z")).decision).toEqual({ action: "idle" });
    completeIngestRun(runId, report({ santander: null, santander_state: STATE }));
    await jobQueueTick(new Date("2099-06-10T18:45:00Z"), { request: feeder.request, notified: new Set() });
    expect(feeder.calls.at(-1)).toMatchObject({ kind: "nightly", reason: MANUAL_RUN_REASON });
  });

  it("moves up a run of the same kind already queued instead of adding one", () => {
    const scheduled = ingestSchedulerTick(new Date("2099-06-10T18:30:05Z"));
    const out = startManualIngestRun(scheduled.decision.action === "request" ? scheduled.decision.kind : "hourly", AT, true);
    expect(out).toMatchObject({ status: "queued", coalesced: true, job_id: scheduled.job_id });
    expect(jobById(scheduled.job_id!)).toMatchObject({ enqueued_by: "manual", reason: MANUAL_RUN_REASON, stale_after: null });
  });
});

describe("manual runs and the preventive guards", () => {
  const AT = new Date("2099-06-10T18:40:00Z");
  beforeEach(clear);
  afterEach(clear);

  const payload = (id: number) => JSON.parse(jobById(id)!.payload_json) as { slot: string; manual?: true };

  it("keeps the manual marker whichever order a scheduler enqueue and a manual click land in", () => {
    // Scheduled first, then the click: the job becomes manual.
    const scheduled = enqueueIngestRun("hourly", new Date("2099-06-10T18:30:00Z"), ":30 slot", SCHEDULER_ENQUEUED_BY, AT);
    expect(payload(scheduled.job.id).manual).toBeUndefined();
    startManualIngestRun("hourly", AT, true);
    expect(payload(scheduled.job.id).manual).toBe(true);
    // The next scheduler tick landing on the queued manual job does not drop it.
    enqueueIngestRun("hourly", new Date("2099-06-10T19:30:00Z"), ":30 slot", SCHEDULER_ENQUEUED_BY, AT);
    expect(payload(scheduled.job.id)).toMatchObject({ slot: "2099-06-10T19:30:00.000Z", manual: true });
    expect(jobById(scheduled.job.id)).toMatchObject({ enqueued_by: "manual", stale_after: null });
  });

  it("a scheduled run stays unmarked", () => {
    const job = enqueueIngestRun("nightly", NIGHTLY, "22:30 slot", SCHEDULER_ENQUEUED_BY, AT).job;
    expect(payload(job.id)).toEqual({ slot: NIGHTLY.toISOString() });
  });

  it("a manual run is requested with manual and skips the gap behind the bank's last attempt; the attempt is still recorded", async () => {
    db.prepare(`INSERT INTO ingest_runs (kind, slot_at, status, reason) VALUES ('nightly', ?, 'done', 'test')`).run("2099-06-10T02:30:00.000Z");
    const recent = { ...STATE, last_attempt_at: "2099-06-10T18:30:00.000Z", last_success_at: "2099-06-10T18:30:00.000Z" };
    const feeder = fakeFeeder({ status: "accepted" });
    // Seed the bank's latest state through a finished run.
    const seedAt = new Date("2099-06-10T18:00:00Z");
    const seedJob = enqueueIngestRun("hourly", seedAt, "seed", SCHEDULER_ENQUEUED_BY, seedAt).job;
    claimJob(seedJob.id, "ingest-service", seedAt);
    const seed = markIngestRunRequested("hourly", seedAt, "seed", seedAt, null, seedJob.id);
    completeIngestRun(seed, report({ santander: null, santander_state: recent }));
    expect(startManualIngestRun("hourly", AT, true)).toMatchObject({ status: "queued" });
    await jobQueueTick(AT, { request: feeder.request, notified: new Set() });
    expect(feeder.calls.at(-1)).toMatchObject({ manual: true, santanderFetch: { mode: "balance-poll" } });
    completeIngestRun(lastRunId(feeder), report({ santander: null, santander_state: { ...recent, last_attempt_at: AT.toISOString() } }));
    // The next scheduled poll, 25 min later, sees that attempt: the gap applies to it, with no manual flag.
    const next = new Date("2099-06-10T19:05:00Z");
    enqueueIngestRun("hourly", new Date("2099-06-10T19:00:00Z"), ":30 slot", SCHEDULER_ENQUEUED_BY, next);
    await jobQueueTick(next, { request: feeder.request, notified: new Set() });
    expect(feeder.calls.at(-1)).toMatchObject({ kind: "hourly", santanderFetch: null });
    expect(feeder.calls.at(-1)!.manual).toBeUndefined();
  });
});

describe("run reports", () => {
  let server: Server | null = null;
  beforeEach(() => {
    messageIdFloor = (db.prepare(`SELECT COALESCE(MAX(id), 0) AS m FROM app_messages`).get() as { m: number }).m;
    clear();
  });
  afterEach(async () => {
    clear();
    const s = server;
    server = null;
    if (s) await new Promise<void>((r) => s.close(() => r()));
  });

  async function start(): Promise<string> {
    const app = express();
    app.use(express.json());
    registerIngestRoutes(app, { auth: { token: null, allowRemote: false, demoMode: false } });
    registerJobRoutes(app, { auth: { token: null, allowRemote: false, demoMode: false } });
    const s = await new Promise<Server>((resolve) => {
      const started: Server = app.listen(0, "127.0.0.1", () => resolve(started));
    });
    server = s;
    return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
  }

  it("records a finished run and its job, and refuses a second report", async () => {
    const feeder = fakeFeeder({ status: "accepted" });
    const { job_id } = await step("2099-06-11T02:30:10Z", feeder);
    const run_id = lastRunId(feeder);
    const base = await start();
    const client = createIngestClient({ baseUrl: base, feederId: "vitest" });
    const failed = report({
      exit_code: 1,
      steps: [
        { label: "fetch Santander", ok: true, seconds: 400 },
        { label: "inbox pipeline", ok: false, seconds: 12 },
      ],
    });
    await client.completeRun(run_id, failed);
    expect(ingestRunById(run_id)).toMatchObject({ status: "failed", exit_code: 1, failed_steps: 1, santander_outcome: "ok" });
    expect(jobById(job_id!)).toMatchObject({ status: "failed", error: "exit 1, 1 failed step(s)" });
    expect(runMessages()).toEqual([
      expect.objectContaining({ kind: "notification", title: "Sources poll (full) failed", body: expect.stringMatching(/inbox pipeline/) }),
    ]);
    await expect(client.completeRun(run_id, failed)).rejects.toThrow(/run_not_waiting/);
    await expect(client.completeRun(999_999, failed)).rejects.toThrow(/unknown_ingest_run/);
    expect(listRecentIngestRuns(1)[0]?.id).toBe(run_id);
  });

  it("keeps a run's planned shape while it is in flight, drawn pending, and refuses it once reported", async () => {
    const feeder = fakeFeeder({ status: "accepted" });
    await step("2099-06-11T02:30:10Z", feeder);
    const run_id = lastRunId(feeder);
    const base = await start();
    const client = createIngestClient({ baseUrl: base, feederId: "vitest" });
    const units = [
      { id: "mail", label: "Mail", stage: "start" as const, after: [] },
      { id: "inbox", label: "Inbox", stage: "feeds" as const, after: ["mail"] },
    ];
    // A shape that does not hold (a wait for an undeclared unit) is refused and keeps nothing.
    const bad = await fetch(`${base}/api/ingest/runs/${run_id}/shape`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ units: [units[1]] }),
    });
    expect([bad.status, ((await bad.json()) as { error: string }).error]).toEqual([400, "invalid_run_shape"]);
    expect(ingestRunById(run_id)!.planned_units_json).toBeNull();
    await client.reportRunShape(run_id, { units });
    const p = buildIngestRunPipeline(ingestRunById(run_id)!);
    expect(p.layout).toBe("pipeline");
    expect(p.units.map((u) => [u.id, u.status])).toEqual([
      ["mail", "pending"],
      ["inbox", "pending"],
    ]);
    expect(p.edges).toEqual([{ from: "mail", to: "inbox", blocked: false }]);
    await client.completeRun(run_id, report({ steps: [{ label: "fetch mail", ok: true, seconds: 1 }] }));
    await expect(client.reportRunShape(run_id, { units })).rejects.toThrow(/run_not_waiting/);
    await expect(client.reportRunShape(999_999, { units })).rejects.toThrow(/unknown_ingest_run/);
    expect(buildIngestRunPipeline(ingestRunById(run_id)!).layout).toBe("steps");
  });

  it("keeps the latest progress of a run in flight, ignores an older one, and refuses it before the shape and after the report", async () => {
    const feeder = fakeFeeder({ status: "accepted" });
    await step("2099-06-11T02:30:10Z", feeder);
    const run_id = lastRunId(feeder);
    const base = await start();
    const client = createIngestClient({ baseUrl: base, feederId: "vitest" });
    const units = [
      { id: "mail", label: "Mail", stage: "start" as const, after: [] },
      { id: "inbox", label: "Inbox", stage: "feeds" as const, after: ["mail"] },
    ];
    const running = {
      seq: 1,
      units: [{ id: "mail", state: "running" as const }],
      steps: [],
      running: [{ unit: "mail", label: "fetch mail", started_at: "2099-06-11T02:00:12.000Z" }],
    };
    const ran = {
      seq: 2,
      units: [
        { id: "mail", state: "ran" as const },
        { id: "inbox", state: "running" as const },
      ],
      steps: [{ label: "fetch mail", ok: true, seconds: 1, unit: "mail" }],
      running: [{ unit: "inbox", label: "file inbox", started_at: "2099-06-11T02:00:14.000Z" }],
    };
    await expect(client.reportRunProgress(run_id, running)).rejects.toThrow(/run_shape_missing/);
    await client.reportRunShape(run_id, { units });
    await client.reportRunProgress(run_id, running);
    expect(buildIngestRunPipeline(ingestRunById(run_id)!).units.map((u) => u.status)).toEqual(["running", "pending"]);
    await client.reportRunProgress(run_id, ran);
    // A late retry of the older snapshot is accepted and changes nothing.
    await client.reportRunProgress(run_id, running);
    const p = buildIngestRunPipeline(ingestRunById(run_id)!);
    expect(p.units.map((u) => [u.status, u.running_step?.label ?? null])).toEqual([
      ["ok", null],
      ["running", "file inbox"],
    ]);
    // A unit the shape does not hold is refused, over the wire (the client would send it as it is).
    const bad = await fetch(`${base}/api/ingest/runs/${run_id}/progress`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ seq: 3, units: [{ id: "ghost", state: "ran" }], steps: [], running: [] }),
    });
    expect([bad.status, ((await bad.json()) as { error: string }).error]).toEqual([400, "invalid_run_progress"]);
    await expect(client.reportRunProgress(999_999, ran)).rejects.toThrow(/unknown_ingest_run/);
    await client.completeRun(run_id, report({ steps: [{ label: "fetch mail", ok: true, seconds: 1 }] }));
    await expect(client.reportRunProgress(run_id, { ...ran, seq: 4 })).rejects.toThrow(/run_not_waiting/);
    // The report replaces the snapshot: nothing in flight is left on a finished run.
    expect(ingestRunById(run_id)!.progress_json).toBeNull();
  });

  it("heartbeats a running job, and refuses one that is not running", async () => {
    const feeder = fakeFeeder({ status: "accepted" });
    const { job_id } = await step("2099-06-11T02:30:10Z", feeder);
    const client = createIngestClient({ baseUrl: await start(), feederId: "vitest" });
    await client.heartbeatJob(job_id!);
    expect(jobById(job_id!)!.heartbeat_at! > "2099").toBe(false); // stamped with the real clock
    completeIngestRun(lastRunId(feeder), report());
    await expect(client.heartbeatJob(job_id!)).rejects.toThrow(/job_not_running/);
    await expect(client.heartbeatJob(999_999)).rejects.toThrow(/unknown_job/);
  });

  it("takes the report of a run marked not started: the service had taken it after all", async () => {
    const down = fakeFeeder({ status: "unreachable", detail: "The operation was aborted due to timeout" });
    const { job_id } = await step("2099-06-11T02:30:10Z", down);
    const run_id = lastRunId(down);
    expect(ingestRunById(run_id)).toMatchObject({ status: "not_started" });
    const client = createIngestClient({ baseUrl: await start(), feederId: "vitest" });
    await client.completeRun(run_id, report());
    expect(ingestRunById(run_id)).toMatchObject({ status: "done" });
    expect(jobById(job_id!)).toMatchObject({ status: "done" });
  });

  it("marks a clean run done", async () => {
    const feeder = fakeFeeder({ status: "accepted" });
    await step("2099-06-11T02:30:10Z", feeder);
    const client = createIngestClient({ baseUrl: await start(), feederId: "vitest" });
    await client.completeRun(lastRunId(feeder), report());
    expect(ingestRunById(lastRunId(feeder))).toMatchObject({ status: "done", failed_steps: 0 });
    expect(runMessages().map((m) => m.title)).toEqual(["Sources poll (full)"]);
  });

  it("records nothing for a dry run or a quiet hourly poll", async () => {
    const feeder = fakeFeeder({ status: "accepted" });
    await step("2099-06-11T02:30:10Z", feeder);
    completeIngestRun(lastRunId(feeder), report({ dry_run: true }));
    await step("2099-06-11T03:30:05Z", feeder);
    const hourly = lastRunId(feeder);
    completeIngestRun(hourly, report({ santander: null, activity: false }));
    expect(runMessages()).toEqual([]);
    expect(ingestRunById(hourly)).toMatchObject({ status: "done", activity: 0 });
  });
});

describe("the questions to the ingest service", () => {
  /** A service that answers both the run request and the switches question the same. */
  async function stubService(status: number, body: unknown): Promise<{ env: NodeJS.ProcessEnv; close: () => Promise<void> }> {
    const app = express();
    app.post("/runs", (_req, res) => void res.status(status).json(body));
    app.get("/source-switches", (_req, res) => void res.status(status).json(body));
    const s = await new Promise<Server>((resolve) => {
      const started: Server = app.listen(0, "127.0.0.1", () => resolve(started));
    });
    return {
      env: { INGEST_URL: `http://127.0.0.1:${(s.address() as AddressInfo).port}` },
      close: () => new Promise<void>((r) => s.close(() => r())),
    };
  }

  it("reads the service running or having run this same run as accepted", async () => {
    const cases: [number, unknown, FeederAnswer["status"]][] = [
      [409, { error: "busy", running: { run_id: 50, kind: "nightly", started_at: "2099-06-11T02:33:04.679Z" } }, "accepted"],
      [409, { error: "already_ran", run_id: 50 }, "accepted"],
      [409, { error: "busy", running: { run_id: 49, kind: "hourly", started_at: "2099-06-11T02:30:00.000Z" } }, "busy"],
    ];
    for (const [status, body, expected] of cases) {
      const svc = await stubService(status, body);
      try {
        const request = { run_id: 50, job_id: 7, kind: "nightly" as const, reason: "x", santander_fetch: null, afp_uno_fetch: null, afc_fetch: null, payslips: null, metlife_read: null, lider_fetch: null, santander_promos_fetch: null };
        expect((await requestFeederRun(request, svc.env)).status).toBe(expected);
      } finally {
        await svc.close();
      }
    }
  });

  it("reads the source switches, and throws for a service that has no such answer", async () => {
    const cases: [number, unknown, unknown][] = [
      [200, { source_switches: Object.fromEntries(SOURCE_IDS.map((id) => [id, id === "mail"])) }, "answer"],
      [200, {}, "answer"],
      [404, { error: "not found" }, "throws"],
      [200, { source_switches: { mail: "yes" } }, "throws"],
    ];
    for (const [status, body, expected] of cases) {
      const svc = await stubService(status, body);
      try {
        const read = requestSourceSwitches(svc.env);
        if (expected === "throws") await expect(read).rejects.toThrow();
        else expect(await read).toEqual(body);
      } finally {
        await svc.close();
      }
    }
  });
});

