import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { IngestRunRequest } from "nw-tracker-contracts";
import { db } from "./db.js";
import { MANUAL_ENQUEUED_BY, enqueueIngestRun, type FeederAnswer } from "./ingestRunScheduler.js";
import { listRecentIngestRuns } from "./ingestRuns.js";
import { INGEST_SERVICE_RESOURCE } from "./jobKinds.js";
import { jobById } from "./jobQueue.js";
import { jobQueueTick } from "./jobQueueExecutor.js";
import { DISPATCH_FAILURE_RETRY_MS } from "./jobQueuePolicy.js";
import { clearJobs, setPersonJobHistoryAside } from "./test/jobQueueTestUtils.js";

// This file empties the queue and the run table around every test.
setPersonJobHistoryAside();

const T0 = new Date("2099-06-11T15:00:00.000Z");
const at = (seconds: number) => new Date(T0.getTime() + seconds * 1000);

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

function feeder(answer: () => Promise<FeederAnswer>) {
  const calls: IngestRunRequest[] = [];
  return {
    calls,
    request: async (r: IngestRunRequest): Promise<FeederAnswer> => {
      calls.push(r);
      return answer();
    },
  };
}

/** A queued job written straight into the table: a row no producer of this code would write. */
function insertQueued(kind: string, payload: string, priority: number): number {
  const row = db
    .prepare(
      `INSERT INTO jobs (kind, dedupe_key, payload_json, status, priority, not_before, stale_after, resources_json, lease_ms,
         enqueued_by, reason, created_at)
       VALUES (?, NULL, ?, 'queued', ?, NULL, NULL, ?, 300000, 'vitest', 'vitest: a broken row', ?) RETURNING id`
    )
    .get(kind, payload, priority, JSON.stringify([INGEST_SERVICE_RESOURCE]), T0.toISOString()) as { id: number };
  return row.id;
}

function manualHourly(): number {
  return enqueueIngestRun("hourly", T0, "vitest: the job behind", MANUAL_ENQUEUED_BY, T0, true).job.id;
}

describe("one bad job does not stop the queue", () => {
  it("supersedes a job of an unknown kind ahead of a good one, which starts on the next tick", async () => {
    const bad = insertQueued("vitest.no-such-kind", "{}", 99);
    const good = manualHourly();
    const f = feeder(async () => ({ status: "accepted" }));
    await jobQueueTick(at(0), { request: f.request, notified: new Set() });
    expect(jobById(bad)).toMatchObject({ status: "superseded", error: expect.stringMatching(/unknown kind/) });
    await jobQueueTick(at(30), { request: f.request, notified: new Set() });
    expect(f.calls.map((c) => c.job_id)).toEqual([good]);
    expect(jobById(good)).toMatchObject({ status: "running" });
  });

  it("holds back a job whose start throws, without the ingest service, so the next job starts", async () => {
    // A nightly with no slot: its dispatcher throws before claiming it.
    const bad = insertQueued("ingest.nightly", "{}", 50);
    const good = manualHourly();
    const f = feeder(async () => ({ status: "accepted" }));
    await jobQueueTick(at(0), { request: f.request, notified: new Set() });
    expect(jobById(bad)).toMatchObject({
      status: "queued",
      not_before: new Date(T0.getTime() + DISPATCH_FAILURE_RETRY_MS).toISOString(),
      error: expect.stringMatching(/has no slot/),
    });
    await jobQueueTick(at(30), { request: f.request, notified: new Set() });
    expect(f.calls.map((c) => c.job_id)).toEqual([good]);
  });

  it("hands a job back to the queue when its dispatch throws after the claim, its run not started", async () => {
    const job = manualHourly();
    const f = feeder(async () => {
      throw new Error("vitest: the request broke");
    });
    await jobQueueTick(at(0), { request: f.request, notified: new Set() });
    expect(f.calls).toHaveLength(1);
    expect(jobById(job)).toMatchObject({
      status: "queued",
      worker: null,
      not_before: new Date(T0.getTime() + DISPATCH_FAILURE_RETRY_MS).toISOString(),
      error: expect.stringMatching(/vitest: the request broke/),
    });
    expect(listRecentIngestRuns().find((r) => r.job_id === job)).toMatchObject({ status: "not_started" });
  });
});
