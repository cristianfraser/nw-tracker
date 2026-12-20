import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { MailDueAnswer } from "nw-tracker-contracts";
import { db } from "./db.js";
import { mailProbeTick } from "./ingestMailProbe.js";
import { claimJob, jobById, queuedByDedupeKey } from "./jobQueue.js";
import { clearJobs, setPersonJobHistoryAside } from "./test/jobQueueTestUtils.js";

// This file empties the queue and the run table around every test.
setPersonJobHistoryAside();

const AT = new Date("2099-06-10T18:42:00Z");

function clear() {
  clearJobs();
  db.prepare(`DELETE FROM ingest_runs`).run();
}
beforeEach(clear);
afterEach(clear);

/** A probe that answers `answer` and counts its calls. */
function probe(answer: MailDueAnswer | null) {
  const calls = { n: 0 };
  return { calls, ask: async () => (calls.n++, answer) };
}

describe("the mail probe", () => {
  it("queues one mail run naming what is due, and nothing when nothing is", async () => {
    const quiet = probe({ due: [], ms: 120 });
    expect(await mailProbeTick(AT, quiet.ask)).toEqual({ action: "none", ms: 120 });
    expect(queuedByDedupeKey("ingest.mail")).toBeNull();

    const due = probe({ due: [{ atom: "santander-docs", reason: "new mail (1)" }, { atom: "broker-fetch", reason: "last good run 61 min ago" }], ms: 300 });
    const outcome = await mailProbeTick(AT, due.ask);
    expect(outcome.action).toBe("queued");
    const job = queuedByDedupeKey("ingest.mail");
    expect(job).toMatchObject({ kind: "ingest.mail", reason: "mail due: santander-docs (new mail (1)), broker-fetch (last good run 61 min ago)" });
  });

  it("queues the run the stored state makes due when the probe failed, and says the probe failed", async () => {
    const failed = probe({ due: [{ atom: "broker-fetch", reason: "last good run 61 min ago" }], ms: 5, probe_error: "imap down" });
    expect(await mailProbeTick(AT, failed.ask)).toMatchObject({ action: "queued", probe_error: "imap down" });
    expect(queuedByDedupeKey("ingest.mail")).not.toBeNull();
  });

  it("does not ask while a mail run is queued or running, nor when the service is running one", async () => {
    await mailProbeTick(AT, probe({ due: [{ atom: "lider-statements", reason: "new mail (1)" }], ms: 1 }).ask);
    const queued = queuedByDedupeKey("ingest.mail");
    expect(queued).not.toBeNull();
    const behindQueued = probe({ due: [], ms: 1 });
    expect(await mailProbeTick(AT, behindQueued.ask)).toEqual({ action: "waited" });
    expect(behindQueued.calls.n).toBe(0);

    expect(claimJob(queued!.id, "vitest-mail-probe", AT)).toBe(true);
    expect(jobById(queued!.id)?.status).toBe("running");
    const behindRunning = probe({ due: [], ms: 1 });
    expect(await mailProbeTick(AT, behindRunning.ask)).toEqual({ action: "waited" });
    expect(behindRunning.calls.n).toBe(0);

    clear();
    const busyService = probe(null);
    expect(await mailProbeTick(AT, busyService.ask)).toEqual({ action: "waited" });
    expect(busyService.calls.n).toBe(1);
    expect(queuedByDedupeKey("ingest.mail")).toBeNull();
  });
});
