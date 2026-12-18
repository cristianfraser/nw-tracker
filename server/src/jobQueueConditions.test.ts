import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { db } from "./db.js";
import { MANUAL_ENQUEUED_BY, enqueueIngestRun } from "./ingestRunScheduler.js";
import {
  findStuckJobs,
  jobOverdueConditionKey,
  jobWaitingConditionKey,
  settleJobQueueConditions,
  type JobFacts,
} from "./jobQueueConditions.js";
import { cancelJob, claimJob, completeJob, enqueueJob, markJobLost } from "./jobQueue.js";
import { clearJobs, setPersonJobHistoryAside } from "./test/jobQueueTestUtils.js";

// This file empties the queue and the run table around every test.
setPersonJobHistoryAside();

const T0 = new Date("2099-06-11T15:00:00.000Z");
const atMin = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);

function facts(over: Partial<JobFacts> & Pick<JobFacts, "id" | "kind">): JobFacts {
  return {
    reason: "vitest",
    created_at: T0.toISOString(),
    not_before: null,
    started_at: null,
    claimed_at: null,
    heartbeat_at: null,
    lease_ms: 5 * 60_000,
    progress: null,
    error: null,
    ...over,
  };
}

describe("findStuckJobs", () => {
  it("finds a running job past its kind's length only while its worker still heartbeats", () => {
    const running = (heartbeatMin: number) =>
      facts({ id: 1, kind: "ingest.nightly", started_at: T0.toISOString(), claimed_at: T0.toISOString(), heartbeat_at: atMin(heartbeatMin).toISOString() });
    // 2 h 59 min: not yet.
    expect(findStuckJobs({ now: atMin(179), running: [running(178)], queued: [], waits: new Map() }).overdue).toEqual([]);
    expect(findStuckJobs({ now: atMin(181), running: [running(180)], queued: [], waits: new Map() }).overdue).toMatchObject([
      { job: { id: 1 }, limit_ms: 3 * 3_600_000 },
    ]);
    // Silent past its lease: lost, the queue's to write off, not overdue.
    expect(findStuckJobs({ now: atMin(190), running: [running(180)], queued: [], waits: new Map() }).overdue).toEqual([]);
  });

  it("never finds a kind with no expected length (a deploy) overdue", () => {
    const deploy = facts({ id: 2, kind: "deploy", started_at: T0.toISOString(), heartbeat_at: atMin(600).toISOString(), lease_ms: 20 * 60_000 });
    expect(findStuckJobs({ now: atMin(601), running: [deploy], queued: [], waits: new Map() }).overdue).toEqual([]);
  });

  it("counts an executor job's wait from its arrival, whatever its moved not_before says", () => {
    const hourly = facts({ id: 3, kind: "ingest.hourly", not_before: atMin(119).toISOString(), error: "busy: running a nightly run" });
    const wait = { code: "not_before" as const, at: atMin(121).toISOString() };
    expect(findStuckJobs({ now: atMin(119), running: [], queued: [hourly], waits: new Map([[3, wait]]) }).waiting).toEqual([]);
    expect(findStuckJobs({ now: atMin(120), running: [], queued: [hourly], waits: new Map([[3, wait]]) }).waiting).toMatchObject([
      { job: { id: 3 }, limit_ms: 2 * 3_600_000, wait },
    ]);
  });

  it("counts a claim kind queued for later from its not_before, three hours for a kind other than the hourly or unit", () => {
    const gate = facts({ id: 4, kind: "deploy.gate", not_before: atMin(60).toISOString() });
    expect(findStuckJobs({ now: atMin(230), running: [], queued: [gate], waits: new Map() }).waiting).toEqual([]);
    expect(findStuckJobs({ now: atMin(240), running: [], queued: [gate], waits: new Map() }).waiting).toMatchObject([
      { job: { id: 4 }, limit_ms: 3 * 3_600_000, wait: null },
    ]);
  });
});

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

function messages(key: string): { resolved_at: string | null; job_id: number | null }[] {
  return db
    .prepare(`SELECT resolved_at, job_id FROM app_messages WHERE condition_key = ? AND id > ? ORDER BY id`)
    .all(key, messageIdFloor) as { resolved_at: string | null; job_id: number | null }[];
}

describe("settleJobQueueConditions", () => {
  it("raises an overdue nightly once while it runs, and resolves it once the job completes", () => {
    const { job } = enqueueIngestRun("nightly", T0, "vitest: a long nightly", MANUAL_ENQUEUED_BY, T0, true);
    expect(claimJob(job.id, "ingest-service", T0)).toBe(true);
    const key = jobOverdueConditionKey("ingest.nightly");
    db.prepare(`UPDATE jobs SET heartbeat_at = ? WHERE id = ?`).run(atMin(179).toISOString(), job.id);
    settleJobQueueConditions(atMin(179));
    expect(messages(key)).toEqual([]);
    db.prepare(`UPDATE jobs SET heartbeat_at = ? WHERE id = ?`).run(atMin(181).toISOString(), job.id);
    settleJobQueueConditions(atMin(181));
    settleJobQueueConditions(atMin(182));
    expect(messages(key)).toEqual([{ resolved_at: null, job_id: job.id }]);
    completeJob(job.id, { ok: true }, atMin(183));
    settleJobQueueConditions(atMin(183));
    expect(messages(key)).toEqual([{ resolved_at: expect.any(String), job_id: job.id }]);
  });

  it("resolves an overdue run once it is lost; a hand-resolved key stays resolved for the same job", () => {
    const { job } = enqueueIngestRun("hourly", T0, "vitest: a long hourly", MANUAL_ENQUEUED_BY, T0, true);
    claimJob(job.id, "ingest-service", T0);
    db.prepare(`UPDATE jobs SET heartbeat_at = ? WHERE id = ?`).run(atMin(91).toISOString(), job.id);
    const key = jobOverdueConditionKey("ingest.hourly");
    settleJobQueueConditions(atMin(92));
    db.prepare(`UPDATE app_messages SET resolved_at = datetime('now'), resolved_by = 'hand' WHERE condition_key = ?`).run(key);
    settleJobQueueConditions(atMin(93));
    expect(messages(key)).toHaveLength(1);
    markJobLost(job.id, atMin(100), "vitest: no heartbeat");
    settleJobQueueConditions(atMin(100));
    expect(messages(key)).toHaveLength(1);
  });

  it("raises a claim job nobody claimed for three hours, naming why, and resolves it once cancelled", () => {
    const { job } = enqueueJob(
      { kind: "condition.triage", dedupe_key: null, payload: {}, enqueued_by: "vitest", reason: "vitest: no worker", not_before: T0 },
      T0
    );
    const key = jobWaitingConditionKey("condition.triage");
    settleJobQueueConditions(atMin(179));
    expect(messages(key)).toEqual([]);
    settleJobQueueConditions(atMin(181));
    expect(messages(key)).toEqual([{ resolved_at: null, job_id: job.id }]);
    const body = (db.prepare(`SELECT body FROM app_messages WHERE condition_key = ?`).get(key) as { body: string }).body;
    expect(body).toMatch(/no worker has claimed it/);
    cancelJob(job.id, atMin(182));
    settleJobQueueConditions(atMin(182));
    expect(messages(key)).toEqual([{ resolved_at: expect.any(String), job_id: job.id }]);
  });
});
