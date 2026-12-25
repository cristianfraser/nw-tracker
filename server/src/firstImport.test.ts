import { describe, expect, it } from "vitest";
import { MAIL_HISTORY_STEP_LABELS } from "nw-tracker-contracts";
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

/** The newest run's report, or its progress so far; `skipped` are the labels its gates left out. */
function run(kind: string, column: "steps_json" | "progress_json", steps: object[], skipped: string[] = []): void {
  insertRun(kind, column === "steps_json" ? "done" : "requested");
  report(column, steps, skipped);
}
function report(column: "steps_json" | "progress_json", steps: object[], skipped: string[] = []): void {
  const units = [{ id: "mail", skipped: skipped.map((label) => ({ label, reason: "vitest" })) }];
  const [stored, shape] = column === "steps_json" ? [steps, JSON.stringify(units)] : [{ steps, units }, null];
  db.prepare(`UPDATE ingest_runs SET steps_json = NULL, progress_json = NULL, units_json = ? WHERE id = (SELECT MAX(id) FROM ingest_runs)`).run(shape);
  db.prepare(`UPDATE ingest_runs SET ${column} = ? WHERE id = (SELECT MAX(id) FROM ingest_runs)`).run(JSON.stringify(stored));
}
const passed = (label: string) => ({ label, ok: true });
const read = (label: string, done: number, total = 120) => ({ label, ok: true, first_read: { done, total } });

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
      // Every step of an installation has been read before; the ones below are new.
      run("nightly", "steps_json", MAIL_HISTORY_STEP_LABELS.map(passed));
      expect(mailFirstReadMonths()).toBeNull();
      run("mail", "steps_json", [
        { label: "a", ok: true, first_read: { done: 10, total: 120 } },
        { label: "b", ok: true, first_read: { done: 40, total: 60 } },
        { label: "c", ok: true, first_read: { done: 5, total: 5 } },
      ]);
      // 55 of the 185 months of the three, over the 120 the longest history has.
      expect(mailFirstReadMonths()).toEqual({ done: 35, total: 120 });
      run("mail", "progress_json", [{ label: "a", ok: true, first_read: { done: 30, total: 120 } }, { label: "b", ok: false }]);
      expect(mailFirstReadMonths()).toEqual({ done: 48, total: 120 });
      run("mail", "steps_json", [{ label: "a", ok: true, first_read: { done: 1, total: 120 } }]);
      db.prepare(`UPDATE ingest_runs SET dry_run = 1 WHERE id = (SELECT MAX(id) FROM ingest_runs)`).run();
      expect(mailFirstReadMonths()).toEqual({ done: 48, total: 120 });
      // One ends, read twice in one run: what it read still counts while the other goes on.
      run("mail", "steps_json", [
        { label: "a", ok: true, first_read: { done: 60, total: 120 } },
        { label: "a", ok: true, first_read: { done: 120, total: 120 } },
      ]);
      expect(mailFirstReadMonths()).toEqual({ done: 107, total: 120 });
      run("mail", "steps_json", [{ label: "a", ok: true }]);
      expect(mailFirstReadMonths()).toEqual({ done: 107, total: 120 });
      run("mail", "steps_json", [{ label: "b", ok: true }]);
      expect(mailFirstReadMonths()).toBeNull();
    });
  });

  it("the count of a new mailbox never goes back, and stands until every mail step has read its history", async () => {
    await onNewInstallation({ rates: true }, () => {
      const [first, second, last, ...others] = MAIL_HISTORY_STEP_LABELS;
      const lender = others.pop()!;
      const seen: number[] = [];
      const look = () => {
        const months = mailFirstReadMonths();
        expect(months, `after ${seen.join(", ")}`).toMatchObject({ total: 120 });
        seen.push(months!.done);
      };
      // The running poll's steps end one by one: what has not begun is not read, so one that ended whole is not all.
      const steps: object[] = [read(first, 120)];
      run("nightly", "progress_json", steps);
      look();
      for (const step of [read(second, 90), read(second, 120), ...others.map((l) => read(l, 60, 60)), read(last, 60)]) {
        steps.push(step);
        report("progress_json", steps);
        look();
      }
      report("steps_json", steps, [lender]);
      look();
      // The next runs go on with the last one; the steps that were read whole have nothing to say of it.
      run("mail", "steps_json", [passed(first), passed(second), read(last, 70)]);
      look();
      run("nightly", "progress_json", [passed(first)]);
      look();
      // It could open one of its two inboxes: fewer months than it had read.
      run("mail", "steps_json", [{ ...read(last, 50), ok: false }]);
      look();
      expect(seen).toEqual([...seen].sort((a, b) => a - b));
      expect(seen.at(-1)).toBeLessThan(120);
      run("mail", "steps_json", [read(last, 120)]);
      expect(mailFirstReadMonths()).toBeNull();
    });
  });

  it("a mail step that failed before it read anything keeps the count open", async () => {
    await onNewInstallation({ rates: true }, () => {
      const [failed, ...others] = MAIL_HISTORY_STEP_LABELS;
      run("nightly", "steps_json", [{ label: failed, ok: false }, ...others.map((l) => read(l, 120))]);
      expect(mailFirstReadMonths()).toEqual({ done: 112, total: 120 });
      run("mail", "steps_json", [read(failed, 120)]);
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
