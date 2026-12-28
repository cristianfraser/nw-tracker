import type { ActivityFeedResponse } from "nw-tracker-contracts/dto/sync";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { insertAppMessage, listAppMessages, resolveAppMessages, withAppMessageJob } from "./appMessages.js";
import { DAILY_POLL_MESSAGE_TITLE, HOURLY_POLL_MESSAGE_TITLE, HOURLY_POLL_NOTICES_TITLE } from "./dailyRunLog.js";
import { db } from "./db.js";
import { completeIngestRun, markIngestRunRequested, recordIngestRunProgress, recordIngestRunShape } from "./ingestRuns.js";
import { SCHEDULER_ENQUEUED_BY, enqueueIngestRun } from "./ingestRunScheduler.js";
import { claimJob, completeJob, heartbeatJob, jobById, markJobLost } from "./jobQueue.js";
import { buildJobQueuePayload, cancelQueuedJob, retryJob } from "./jobQueueView.js";
import { buildActivityFeed } from "./activityFeed.js";
import { enqueueClaimedJob } from "./jobClaims.js";
import { enqueueConditionTriage } from "./conditionTriage/triageQueue.js";
import { clearJobs, setPersonJobHistoryAside } from "./test/jobQueueTestUtils.js";

// This file empties the queue and the run table around every test.
setPersonJobHistoryAside();

const T0 = new Date("2099-06-11T02:00:00.000Z");
const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);

function clear() {
  clearJobs();
  db.prepare(`DELETE FROM ingest_runs`).run();
}

const previousFlag = process.env.INGEST_SCHEDULER_ENABLED;
beforeEach(() => {
  clear();
  process.env.INGEST_SCHEDULER_ENABLED = "1";
});
afterEach(() => {
  clear();
  if (previousFlag === undefined) delete process.env.INGEST_SCHEDULER_ENABLED;
  else process.env.INGEST_SCHEDULER_ENABLED = previousFlag;
});

/** The feed's job lines: a condition another test file left open adds a line above them, which these tests are not about. */
function jobLines(feed: ActivityFeedResponse) {
  return feed.lines.filter((l) => l.kind === "job");
}

describe("linked rail and the activity feed", () => {
  const SHA = "3f9a2c1d0e5b6a7980112233445566778899aabb";

  it("links a queued deploy to the test gate of its commit, past a poll running beside them", () => {
    const gate = enqueueClaimedJob({ kind: "deploy.gate", sha: SHA, reason: "main moved" }, T0).job;
    claimJob(gate.id, "deploy-agent", at(1));
    const hourly = enqueueIngestRun("hourly", at(2), ":30 slot", SCHEDULER_ENQUEUED_BY, at(2)).job;
    claimJob(hourly.id, "ingest-service", at(2));
    const deploy = enqueueClaimedJob({ kind: "deploy", sha: SHA, reason: "main moved" }, at(3)).job;
    const p = buildJobQueuePayload(at(4));
    expect(p.now).toEqual([gate.id, hourly.id, deploy.id]);
    expect(p.now_rail.lanes).toBe(1);
    expect([gate.id, hourly.id, deploy.id].map((id) => p.now_rail.rails[id]?.[0]?.shape)).toEqual(["start", "pass", "end"]);
    expect(p.running.find((j) => j.id === gate.id)?.subject).toBe("3f9a2c1");

    const feed = buildActivityFeed(at(4));
    // Newest first by the time each line shows: the deploy arrived last, the tests started first.
    expect(jobLines(feed).map((l) => [l.job_id, l.rail[0]?.shape ?? null])).toEqual([
      [deploy.id, "start"],
      [hourly.id, "pass"],
      [gate.id, "end"],
    ]);
    expect(feed).toMatchObject({ lanes: 1, running: 2, queued: 1 });
  });

  it("joins a deploy to the test gate it waits for: queued behind it, then running, then both finished", () => {
    // The deploy agent queues the deploy as soon as its gate is granted.
    const gate = enqueueClaimedJob({ kind: "deploy.gate", sha: SHA, reason: "main moved" }, T0).job;
    claimJob(gate.id, "deploy-agent", at(1));
    const deploy = enqueueClaimedJob({ kind: "deploy", sha: SHA, reason: "main moved" }, at(1)).job;
    const waiting = buildActivityFeed(at(2));
    expect(jobLines(waiting).map((l) => [l.job_id, l.rail[0] ?? null])).toEqual([
      [deploy.id, { shape: "start", tone: "run" }],
      [gate.id, { shape: "end", tone: "run" }],
    ]);
    completeJob(gate.id, { ok: true }, at(20));
    claimJob(deploy.id, "deploy-agent", at(21));
    const running = buildActivityFeed(at(22));
    expect(jobLines(running).map((l) => [l.job_id, l.rail[0] ?? null])).toEqual([
      [deploy.id, { shape: "start", tone: "run" }],
      [gate.id, { shape: "end", tone: "run" }],
    ]);
    completeJob(deploy.id, { ok: true }, at(25));
    const feed = buildActivityFeed(at(26));
    expect(jobLines(feed).map((l) => [l.job_id, l.rail[0] ?? null])).toEqual([
      [deploy.id, { shape: "start", tone: "done" }],
      [gate.id, { shape: "end", tone: "done" }],
    ]);
    const p = buildJobQueuePayload(at(26));
    expect(p.recent_rail.lanes).toBe(1);
    expect(p.now_rail.lanes).toBe(1);
    expect([deploy.id, gate.id].map((id) => p.recent_rail.rails[id]?.[0])).toEqual([
      { shape: "start", tone: "done" },
      { shape: "end", tone: "done" },
    ]);
  });

  it("serves the steps a worker heartbeats, counted, and a step still running when the job ended as stopped", () => {
    const gate = enqueueClaimedJob({ kind: "deploy.gate", sha: SHA, reason: "main moved" }, T0).job;
    claimJob(gate.id, "deploy-agent", at(1));
    expect(buildJobQueuePayload(at(2)).running[0]).toMatchObject({ steps: null, step_count: null });
    heartbeatJob(gate.id, at(2), "server lint", [
      { name: "typecheck and conventions", state: "passed", seconds: 41 },
      { name: "server lint", state: "running", seconds: null },
      { name: "server tests", state: "pending", seconds: null },
    ]);
    // A heartbeat with progress alone keeps the steps.
    heartbeatJob(gate.id, at(3), "server lint");
    const running = buildJobQueuePayload(at(3)).running[0];
    expect(running?.steps?.map((st) => st.state)).toEqual(["passed", "running", "pending"]);
    expect(running?.step_count).toEqual({ done: 1, total: 3 });

    completeJob(gate.id, { ok: false, error: "the agent stopped" }, at(4));
    const done = buildJobQueuePayload(at(4)).recent.find((j) => j.id === gate.id);
    expect(done?.steps?.map((st) => st.state)).toEqual(["passed", "stopped", "pending"]);
  });

  it("times the running step from the first heartbeat that names it, against what it usually takes", () => {
    const steps = (lint: number | null, tests: "pending" | "running" | "passed", testSeconds: number | null = null) => [
      { name: "server lint", state: lint == null ? ("running" as const) : ("passed" as const), seconds: lint },
      { name: "server tests", state: tests, seconds: testSeconds },
    ];
    const finished = (start: number, ok: boolean, lint: number, tests: number) => {
      const j = enqueueClaimedJob({ kind: "deploy.gate", sha: SHA, reason: "main moved" }, at(start)).job;
      claimJob(j.id, "deploy-agent", at(start));
      heartbeatJob(j.id, at(start + 1), undefined, steps(lint, "passed", tests));
      completeJob(j.id, { ok }, at(start + 2));
    };
    const running = (minute: number) => buildJobQueuePayload(at(minute)).running[0]?.steps?.map((s) => [s.elapsed_seconds, s.usual_seconds]);

    finished(0, true, 60, 200);
    finished(3, true, 70, 240);
    finished(6, false, 1, 1);
    const gate = enqueueClaimedJob({ kind: "deploy.gate", sha: SHA, reason: "main moved" }, at(9)).job;
    claimJob(gate.id, "deploy-agent", at(9));
    heartbeatJob(gate.id, at(10), "server lint", steps(null, "pending"));
    // Two good jobs say too little; the failed one does not count.
    expect(running(11)).toEqual([[60, null], [null, null]]);
    // A later heartbeat keeps the start, and the next step gets its own.
    heartbeatJob(gate.id, at(11), "server lint", steps(null, "pending"));
    expect(running(12)).toEqual([[120, null], [null, null]]);
    heartbeatJob(gate.id, at(12), "server tests", steps(120, "running"));
    expect(running(13)).toEqual([[null, null], [60, null]]);
    completeJob(gate.id, { ok: false, error: "stopped" }, at(13));
    expect(buildJobQueuePayload(at(14)).recent.find((j) => j.id === gate.id)?.steps?.[1]).toMatchObject({ state: "stopped", elapsed_seconds: null, usual_seconds: null });

    // One slow run does not move the usual time.
    finished(15, true, 65, 900);
    const next = enqueueClaimedJob({ kind: "deploy.gate", sha: SHA, reason: "main moved" }, at(18)).job;
    claimJob(next.id, "deploy-agent", at(18));
    heartbeatJob(next.id, at(19), "server tests", steps(66, "running"));
    expect(running(20)).toEqual([[null, null], [60, 240]]);
  });

  it("counts a poll's units settled of those planned while it runs, on its job and its feed line", () => {
    const job = enqueueIngestRun("hourly", T0, "slot", SCHEDULER_ENQUEUED_BY, T0).job;
    claimJob(job.id, "ingest-service", at(1));
    const runId = markIngestRunRequested("hourly", T0, "slot", at(1), null, job.id);
    // Before the feeder sends its shape there is nothing to count.
    expect(buildJobQueuePayload(at(2)).running[0]?.step_count).toBeNull();
    recordIngestRunShape(runId, {
      units: [
        { id: "mail", label: "Mail", stage: "start", after: [] },
        { id: "cards", label: "Cards", stage: "feeds", after: ["mail"] },
        { id: "close", label: "Close", stage: "close", after: ["cards"] },
      ],
    });
    recordIngestRunProgress(runId, {
      seq: 1,
      units: [
        { id: "mail", state: "ran" },
        { id: "cards", state: "running" },
      ],
      steps: [],
      running: [{ unit: "cards", label: "card listing", started_at: at(3).toISOString() }],
    });
    expect(buildJobQueuePayload(at(4)).running[0]?.step_count).toEqual({ done: 1, total: 3 });
    const line = buildActivityFeed(at(4)).lines.find((l) => l.kind === "job" && l.job_id === job.id);
    expect(line?.kind === "job" ? line.step_count : undefined).toEqual({ done: 1, total: 3 });
  });

  it("drops a link the five lines cut, and puts the newest open condition first", () => {
    insertAppMessage("notification", "Synthetic condition A", "body", { conditionKey: "test-activity:a" });
    insertAppMessage("notification", "Synthetic condition B", "body", { conditionKey: "test-activity:b" });
    // Raised after every other open one, A among them.
    db.prepare(`UPDATE app_messages SET created_at = datetime('now', '+1 minute') WHERE condition_key = 'test-activity:b'`).run();
    const gate = enqueueClaimedJob({ kind: "deploy.gate", sha: SHA, reason: "main moved" }, T0).job;
    claimJob(gate.id, "deploy-agent", at(1));
    for (let i = 0; i < 3; i++) {
      const h = enqueueIngestRun("hourly", at(2 + i), `:${i} slot`, SCHEDULER_ENQUEUED_BY, at(2 + i)).job;
      if (i === 0) claimJob(h.id, "ingest-service", at(2));
    }
    enqueueClaimedJob({ kind: "deploy", sha: SHA, reason: "main moved" }, at(9));
    const feed = buildActivityFeed(at(10), 4);
    expect(feed.lines[0]).toMatchObject({ kind: "condition", title: "Synthetic condition B", more: feed.open_count - 1 });
    expect(feed.lines).toHaveLength(4);
    // The deploy is the sixth line: cut, so the gate links to nothing shown.
    expect(feed.lanes).toBe(0);
    db.prepare(`DELETE FROM app_messages WHERE condition_key LIKE 'test-activity:%'`).run();
  });
});

describe("job queue view", () => {
  it("shows what runs, what waits and why (structured), and which actions apply", () => {
    const nightly = enqueueIngestRun("nightly", T0, "22:00 slot", SCHEDULER_ENQUEUED_BY, T0).job;
    claimJob(nightly.id, "ingest-service", at(29));
    const hourly = enqueueIngestRun("hourly", at(30), ":30 slot", SCHEDULER_ENQUEUED_BY, at(30)).job;
    const p = buildJobQueuePayload(at(31));
    expect(p.running).toEqual([
      expect.objectContaining({ id: nightly.id, kind_slug: "ingest_nightly", worker: "ingest-service", lease_expires_at: at(34).toISOString(), can_cancel: false, can_retry: false }),
    ]);
    expect(p.queued).toEqual([
      expect.objectContaining({
        id: hourly.id,
        kind_slug: "ingest_hourly",
        can_cancel: true,
        waiting: { code: "resource", resource: "ingest-service", held_by: { id: nightly.id, kind_slug: "ingest_nightly" } },
      }),
    ]);
  });

  it("orders every listed job by arrival, newest first, whatever its state", () => {
    const done = enqueueIngestRun("hourly", T0, ":30 slot", SCHEDULER_ENQUEUED_BY, T0).job;
    cancelQueuedJob(done.id, at(1));
    const nightly = enqueueIngestRun("nightly", at(2), "22:00 slot", SCHEDULER_ENQUEUED_BY, at(2)).job;
    claimJob(nightly.id, "ingest-service", at(3));
    const hourly = enqueueIngestRun("hourly", at(4), ":30 slot", SCHEDULER_ENQUEUED_BY, at(4)).job;
    expect(buildJobQueuePayload(at(5)).order).toEqual([hourly.id, nightly.id, done.id]);
  });

  it("cancels a queued job only, recording its slot as skipped", () => {
    const hourly = enqueueIngestRun("hourly", T0, ":30 slot", SCHEDULER_ENQUEUED_BY, T0).job;
    expect(cancelQueuedJob(hourly.id, at(1))).toEqual({ ok: true });
    expect(jobById(hourly.id)!.status).toBe("cancelled");
    expect(db.prepare(`SELECT status, job_id FROM ingest_runs WHERE kind = 'hourly'`).get()).toEqual({ status: "skipped", job_id: hourly.id });
    expect(cancelQueuedJob(hourly.id, at(2))).toMatchObject({ ok: false, status: 409 });
    expect(cancelQueuedJob(999_999, at(2))).toMatchObject({ ok: false, status: 404 });
    expect(buildJobQueuePayload(at(3)).recent[0]).toMatchObject({ id: hourly.id, status: "cancelled", can_retry: false });
  });

  it("retries a lost ingest run as a manual run queued now", () => {
    const nightly = enqueueIngestRun("nightly", T0, "22:00 slot", SCHEDULER_ENQUEUED_BY, T0).job;
    expect(retryJob(nightly.id, at(1))).toMatchObject({ ok: false, status: 409 });
    claimJob(nightly.id, "ingest-service", T0);
    markJobLost(nightly.id, at(6), "silent");
    expect(buildJobQueuePayload(at(7)).recent[0]).toMatchObject({ id: nightly.id, can_retry: true });
    expect(retryJob(nightly.id, at(7))).toEqual({ ok: true });
    const queued = buildJobQueuePayload(at(7)).queued;
    expect(queued).toEqual([expect.objectContaining({ kind_slug: "ingest_nightly", enqueued_by: "manual", reason: `manual: retry of job ${nightly.id}`, waiting: null })]);
    expect(JSON.parse(jobById(queued[0]!.id)!.payload_json).manual).toBe(true);
  });
});

describe("a job's messages", () => {
  const PREFIX = "vitest-job-messages ";
  const created: number[] = [];
  const report = (steps: { label: string; ok: boolean; seconds: number; notices?: string[] }[]) => ({
    started_at: at(1).toISOString(),
    finished_at: at(3).toISOString(),
    exit_code: 0,
    steps,
    dry_run: false,
    activity: true,
    santander: null,
    santander_state: { last_attempt_at: null, last_success_at: null, login_latched: false, last_catch_up_attempt_at: null, last_payday_attempt_ymd: null },
    lider: null,
    lider_state: null,
  });
  /** A run of `kind` through the queue: enqueued, claimed, requested. */
  function startRun(kind: "nightly" | "hourly"): { jobId: number; runId: number } {
    const job = enqueueIngestRun(kind, T0, "slot", SCHEDULER_ENQUEUED_BY, T0).job;
    claimJob(job.id, "ingest-service", at(1));
    created.push(job.id);
    return { jobId: job.id, runId: markIngestRunRequested(kind, T0, "slot", at(1), null, job.id) };
  }
  // Before the outer afterEach empties the queue: this file's messages go by their job and prefix.
  afterEach(() => {
    if (created.length) db.prepare(`DELETE FROM app_messages WHERE job_id IN (${created.map(() => "?").join(",")})`).run(...created);
    db.prepare(`DELETE FROM app_messages WHERE title LIKE ?`).run(`${PREFIX}%`);
    created.length = 0;
  });

  it("lists the run report and what the run's requests wrote under the job, oldest first", () => {
    const { jobId, runId } = startRun("nightly");
    const finding = withAppMessageJob(jobId, () => insertAppMessage("log", `${PREFIX}import log`, "1 statement"));
    const unattached = insertAppMessage("log", `${PREFIX}sync`, "no job");
    completeIngestRun(runId, report([{ label: "inbox pipeline", ok: true, seconds: 3 }]));

    const job = buildJobQueuePayload(at(4)).recent.find((j) => j.id === jobId)!;
    expect(job.messages.map((m) => [m.id, m.title, m.job_id])).toEqual([
      [finding, `${PREFIX}import log`, jobId],
      [expect.any(Number), DAILY_POLL_MESSAGE_TITLE, jobId],
    ]);
    expect(job.messages.some((m) => m.id === unattached)).toBe(false);
    expect(db.prepare(`SELECT job_id FROM app_messages WHERE id = ?`).get(unattached)).toEqual({ job_id: null });
  });

  it("attaches an hourly poll's report and its separate notices notification to the poll's job", () => {
    const { jobId, runId } = startRun("hourly");
    completeIngestRun(runId, report([{ label: "inbox pipeline", ok: true, seconds: 3, notices: ["Not fetched: A.pdf is over the 25 MB bound"] }]));
    const job = buildJobQueuePayload(at(4)).recent.find((j) => j.id === jobId)!;
    expect(job.messages.map((m) => [m.kind, m.title])).toEqual([
      ["log", HOURLY_POLL_MESSAGE_TITLE],
      ["notification", HOURLY_POLL_NOTICES_TITLE],
    ]);
  });

  it("gives a running and a queued job their messages too, and none to a job that wrote none", () => {
    const { jobId: running } = startRun("nightly");
    const queued = enqueueIngestRun("hourly", at(30), ":30 slot", SCHEDULER_ENQUEUED_BY, at(30)).job;
    created.push(queued.id);
    insertAppMessage("notification", `${PREFIX}unreachable`, "x", { jobId: queued.id });
    const p = buildJobQueuePayload(at(31));
    expect(p.running.find((j) => j.id === running)!.messages).toEqual([]);
    expect(p.queued.find((j) => j.id === queued.id)!.messages.map((m) => m.title)).toEqual([`${PREFIX}unreachable`]);
  });

  it("counts a job's notifications and those whose condition is still open", () => {
    const { jobId } = startRun("nightly");
    const key = `vitest-job-messages:${jobId}`;
    insertAppMessage("log", `${PREFIX}log`, "x", { jobId });
    insertAppMessage("notification", `${PREFIX}finding`, "x", { jobId });
    insertAppMessage("notification", `${PREFIX}open`, "x", { jobId, conditionKey: key });
    const counts = () => {
      const job = buildJobQueuePayload(at(4)).running.find((j) => j.id === jobId)!;
      return [job.notification_count, job.open_notification_count];
    };
    expect(counts()).toEqual([2, 1]);
    resolveAppMessages(key);
    expect(counts()).toEqual([2, 0]);
  });

  it("leaves the job's messages out of the listing that asks for unattached ones only", () => {
    const { jobId } = startRun("nightly");
    const attached = insertAppMessage("log", `${PREFIX}attached`, "x", { jobId });
    const free = insertAppMessage("log", `${PREFIX}free`, "y");
    const all = listAppMessages("log").map((m) => m.id);
    expect(all).toEqual(expect.arrayContaining([attached, free]));
    const unattached = listAppMessages("log", 200, "none");
    expect(unattached.map((m) => m.id)).toContain(free);
    expect(unattached.map((m) => m.id)).not.toContain(attached);
    expect(unattached.every((m) => m.job_id === null)).toBe(true);
  });

  it("an explicit job wins over the scope, and the scope ends with its call", () => {
    const { jobId } = startRun("nightly");
    const none = withAppMessageJob(jobId, () => insertAppMessage("log", `${PREFIX}sync`, "x", { jobId: null }));
    const after = insertAppMessage("log", `${PREFIX}after`, "x");
    const rows = db.prepare(`SELECT id, job_id FROM app_messages WHERE id IN (?, ?) ORDER BY id`).all(none, after);
    expect(rows).toEqual([
      { id: none, job_id: null },
      { id: after, job_id: null },
    ]);
  });
});

describe("a condition triage job's conditions", () => {
  const KEY = "ingest-unit:hourly:vitest-job-view";

  it("lists each condition the job took up with the finding it stored, or its outcome when it stored none", () => {
    const job = enqueueConditionTriage({ keys: [KEY, `${KEY}-2`], manual: true, reason: "vitest" }, T0);
    claimJob(job.id, "condition-triage@vitest", at(1));
    const episode = Number(
      db.prepare(`INSERT INTO app_messages (kind, title, body, condition_key) VALUES ('notification', 'vitest triage view', 'x', ?)`).run(KEY).lastInsertRowid
    );
    const finding = Number(
      db
        .prepare(
          `INSERT INTO condition_findings (condition_key, episode_message_id, basis_message_id, job_id, verdict, confidence, summary, evidence_json, options_json, model, disclosure, snapshot_at)
           VALUES (?, ?, ?, ?, 'unknown', 'low', 'No coded rule fits', '[]', '[]', 'rules', 'none', '2099-06-11T02:01:00Z')`
        )
        .run(KEY, episode, episode, job.id).lastInsertRowid
    );
    try {
      completeJob(
        job.id,
        {
          ok: true,
          result: {
            conditions: [
              { key: KEY, episode_message_id: episode, outcome: "finding", detail: "rules: no coded rule fits" },
              { key: `${KEY}-2`, episode_message_id: episode, outcome: "not_reached", detail: null },
            ],
            yielded: false,
            failure: null,
          },
        },
        at(2)
      );
      const view = buildJobQueuePayload(at(3)).recent.find((j) => j.id === job.id);
      expect(view?.messages).toEqual([]);
      expect(view?.triage).toEqual([
        { key: KEY, outcome: "finding", detail: "rules: no coded rule fits", finding: { id: finding, verdict: "unknown", summary: "No coded rule fits" } },
        { key: `${KEY}-2`, outcome: "not_reached", detail: null, finding: null },
      ]);
    } finally {
      db.prepare(`DELETE FROM condition_findings WHERE id = ?`).run(finding);
      db.prepare(`DELETE FROM app_messages WHERE id = ?`).run(episode);
    }
  });

  it("is null for a job of another kind", () => {
    const hourly = enqueueIngestRun("hourly", T0, ":30 slot", SCHEDULER_ENQUEUED_BY, T0).job;
    expect(buildJobQueuePayload(at(1)).queued.find((j) => j.id === hourly.id)?.triage).toBeNull();
  });
});
