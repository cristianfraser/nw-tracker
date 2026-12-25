import { describe, expect, it } from "vitest";
import { db } from "./db.js";
import { firstImportPending, firstImportWaitsForRates } from "./firstImport.js";
import { mailProbeTick } from "./ingestMailProbe.js";
import { mailFirstReadMonths } from "./mailFirstRead.js";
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

  it("the mail's first read counts each step by its newest report, the running run's too, until all are over", async () => {
    await onNewInstallation({ rates: true }, () => {
      const run = (status: string, column: "steps_json" | "progress_json", steps: object[]): void => {
        insertRun("mail", status);
        db.prepare(`UPDATE ingest_runs SET ${column} = ? WHERE id = (SELECT MAX(id) FROM ingest_runs)`).run(JSON.stringify(column === "steps_json" ? steps : { steps }));
      };
      expect(mailFirstReadMonths()).toBeNull();
      run("done", "steps_json", [
        { label: "a", ok: true, first_read: { done: 10, total: 120 } },
        { label: "b", ok: true, first_read: { done: 40, total: 60 } },
        { label: "c", ok: true, first_read: { done: 5, total: 5 } },
      ]);
      // 55 of the 185 months of the three, over the 120 the longest history has.
      expect(mailFirstReadMonths()).toEqual({ done: 35, total: 120 });
      run("requested", "progress_json", [{ label: "a", ok: true, first_read: { done: 30, total: 120 } }, { label: "b", ok: false }]);
      expect(mailFirstReadMonths()).toEqual({ done: 48, total: 120 });
      run("done", "steps_json", [{ label: "a", ok: true, first_read: { done: 1, total: 120 } }]);
      db.prepare(`UPDATE ingest_runs SET dry_run = 1 WHERE id = (SELECT MAX(id) FROM ingest_runs)`).run();
      expect(mailFirstReadMonths()).toEqual({ done: 48, total: 120 });
      // One ends, read twice in one run: what it read still counts while the other goes on.
      run("done", "steps_json", [
        { label: "a", ok: true, first_read: { done: 60, total: 120 } },
        { label: "a", ok: true, first_read: { done: 120, total: 120 } },
      ]);
      expect(mailFirstReadMonths()).toEqual({ done: 107, total: 120 });
      run("done", "steps_json", [{ label: "a", ok: true }]);
      expect(mailFirstReadMonths()).toEqual({ done: 107, total: 120 });
      run("done", "steps_json", [{ label: "b", ok: true }]);
      expect(mailFirstReadMonths()).toBeNull();
    });
  });

  it("an installation that already imported never waits, whatever its rates", async () => {
    await onNewInstallation({ rates: false }, () => {
      insertRun("nightly", "done");
      expect(firstImportWaitsForRates()).toBeNull();
    });
  });
});
