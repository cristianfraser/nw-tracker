import { describe, expect, it } from "vitest";
import { db } from "./db.js";
import { firstImportPending, firstImportWaitsForRates } from "./firstImport.js";
import { mailProbeTick } from "./ingestMailProbe.js";
import { ingestSchedulerTick } from "./ingestRunScheduler.js";
import { listJobsByStatus } from "./jobQueue.js";

const AT = new Date("2099-06-11T02:31:00Z");

/** A new installation's tables, in a transaction rolled back: no run and, if asked, no dollar history. */
async function onNewInstallation<T>(opts: { rates: boolean }, run: () => T | Promise<T>): Promise<T> {
  db.exec("SAVEPOINT first_import");
  try {
    db.prepare(`DELETE FROM ingest_runs`).run();
    db.prepare(`UPDATE app_messages SET job_id = NULL WHERE job_id IS NOT NULL`).run();
    db.prepare(`DELETE FROM jobs`).run();
    if (!opts.rates) db.prepare(`DELETE FROM fx_daily`).run();
    return await run();
  } finally {
    db.exec("ROLLBACK TO first_import; RELEASE first_import");
  }
}

let slot = 0;
/** Each run on a slot of its own: a kind has one run per slot. */
const insertRun = (kind: string, status: string): void =>
  void db.prepare(`INSERT INTO ingest_runs (kind, slot_at, status, reason) VALUES (?, ?, ?, 'vitest-first-import')`).run(kind, new Date(AT.getTime() + slot++ * 3_600_000).toISOString(), status);

describe("an installation's first import", () => {
  it("is pending until a full sources poll reported, clean or failed", async () => {
    await onNewInstallation({ rates: true }, () => {
      expect(firstImportPending()).toBe(true);
      insertRun("hourly", "done");
      insertRun("mail", "done");
      insertRun("nightly", "requested");
      insertRun("nightly", "lost");
      expect(firstImportPending()).toBe(true);
      insertRun("nightly", "failed");
      expect(firstImportPending()).toBe(false);
    });
  });

  it("waits for the dollar history: no run is queued and no mailbox is asked until it is in", async () => {
    await onNewInstallation({ rates: false }, async () => {
      expect(firstImportWaitsForRates()).toMatch(/dollar history/);
      expect(ingestSchedulerTick(AT)).toEqual({ decision: { action: "idle" }, job_id: null });
      let asked = 0;
      expect(await mailProbeTick(AT, async () => (asked++, { due: [], ms: 1 }))).toEqual({ action: "waited" });
      expect(asked).toBe(0);
      expect(listJobsByStatus("queued")).toEqual([]);
    });
  });

  it("with the rates in, the first tick queues the full sources poll", async () => {
    await onNewInstallation({ rates: true }, () => {
      expect(firstImportWaitsForRates()).toBeNull();
      const outcome = ingestSchedulerTick(AT);
      expect(outcome.decision).toMatchObject({ action: "request", kind: "nightly" });
      expect(listJobsByStatus("queued").map((j) => j.kind)).toEqual(["ingest.nightly"]);
    });
  });

  it("an installation that already imported never waits, whatever its rates", async () => {
    await onNewInstallation({ rates: false }, () => {
      insertRun("nightly", "done");
      expect(firstImportWaitsForRates()).toBeNull();
    });
  });
});
