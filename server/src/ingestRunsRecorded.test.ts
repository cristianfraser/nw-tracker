import { afterEach, describe, expect, it } from "vitest";
import { db } from "./db.js";
import type { DailyRunStep } from "./dailyRunLog.js";
import { ingestRunById, latestRecordedIngestRun, recordIngestRunMessage } from "./ingestRuns.js";

/**
 * The runs' own rows (`ingest_runs.recorded_at`) are what a new run's message decides from: the
 * last successful nightly and the previous hourly poll. Fixtures are recorded in 2099, after every
 * run the test database holds, and removed after each test.
 */
const runIds: number[] = [];
let messageFloor = 0;

function run(
  kind: "nightly" | "hourly",
  recordedAt: string,
  fields: { status?: "done" | "failed" | "lost"; steps?: DailyRunStep[] | null; error?: string; exit_code?: number; activity?: boolean }
): number {
  const id = Number(
    db
      .prepare(
        `INSERT INTO ingest_runs (kind, slot_at, status, reason, finished_at, exit_code, steps_json, error, activity, dry_run, recorded_at)
         VALUES (?, ?, ?, 'vitest-recorded', ?, ?, ?, ?, ?, 0, ?)`
      )
      .run(
        kind,
        recordedAt,
        fields.status ?? "done",
        recordedAt,
        fields.exit_code ?? 0,
        fields.steps === null ? null : JSON.stringify(fields.steps ?? [{ label: "fetch", ok: true }]),
        fields.error ?? null,
        fields.activity ? 1 : 0,
        recordedAt
      ).lastInsertRowid
  );
  runIds.push(id);
  return id;
}

function messagesSince(): { kind: string; title: string }[] {
  return db.prepare(`SELECT kind, title FROM app_messages WHERE id > ? ORDER BY id`).all(messageFloor) as { kind: string; title: string }[];
}

describe("recorded ingest runs", () => {
  afterEach(() => {
    db.prepare(`DELETE FROM app_messages WHERE id > ?`).run(messageFloor);
    if (runIds.length) db.prepare(`DELETE FROM ingest_runs WHERE id IN (${runIds.map(() => "?").join(",")})`).run(...runIds);
    runIds.length = 0;
  });
  const floor = () => {
    messageFloor = (db.prepare(`SELECT COALESCE(MAX(id), 0) AS m FROM app_messages`).get() as { m: number }).m;
  };

  it("reads the latest recorded run of a kind, skipping failures when asked, and leaves out the run being recorded", () => {
    run("nightly", "2099-01-01T01:10:00.000Z", {});
    run("nightly", "2099-01-02T01:10:00.000Z", { status: "failed", steps: [{ label: "fetch Santander", ok: false }] });
    const lost = run("nightly", "2099-01-03T01:10:00.000Z", { status: "lost", steps: null, error: "no heartbeat" });
    expect(latestRecordedIngestRun("nightly")).toEqual({
      at: new Date("2099-01-03T01:10:00.000Z"),
      succeeded: false,
      failedLabels: ["nightly run — no heartbeat"],
    });
    expect(latestRecordedIngestRun("nightly", { succeededOnly: true })?.at).toEqual(new Date("2099-01-01T01:10:00.000Z"));
    expect(latestRecordedIngestRun("nightly", { excludingRunId: lost })?.at).toEqual(new Date("2099-01-02T01:10:00.000Z"));
    // A run written off as lost reported nothing: the scheduler's coverage reads skip it.
    expect(latestRecordedIngestRun("nightly", { reportedOnly: true })?.at).toEqual(new Date("2099-01-02T01:10:00.000Z"));
    // An hourly poll is not a nightly run.
    run("hourly", "2099-01-04T01:30:00.000Z", {});
    expect(latestRecordedIngestRun("nightly")?.at).toEqual(new Date("2099-01-03T01:10:00.000Z"));
    // A run whose steps all passed but that recorded none is a failure, never «all ok».
    run("nightly", "2099-01-05T01:10:00.000Z", { steps: [] });
    expect(latestRecordedIngestRun("nightly", { succeededOnly: true })?.at).toEqual(new Date("2099-01-01T01:10:00.000Z"));
  });

  it("decides an hourly poll's message from the poll recorded before it", () => {
    floor();
    run("hourly", "2099-02-01T12:30:00.000Z", {});
    const first = run("hourly", "2099-02-01T13:30:00.000Z", { status: "failed", steps: [{ label: "fetch broker e-mail", ok: false }] });
    recordIngestRunMessage(ingestRunById(first)!, { nowYmd: "2099-02-01" });
    const again = run("hourly", "2099-02-01T14:30:00.000Z", { status: "failed", steps: [{ label: "fetch broker e-mail", ok: false }] });
    recordIngestRunMessage(ingestRunById(again)!, { nowYmd: "2099-02-01" });
    // Quiet, but it ends the outage: recorded.
    const ended = run("hourly", "2099-02-01T15:30:00.000Z", { steps: [{ label: "fetch broker e-mail", ok: true }] });
    recordIngestRunMessage(ingestRunById(ended)!, { nowYmd: "2099-02-01" });
    // Quiet with a success before it: nothing.
    const quiet = run("hourly", "2099-02-01T16:30:00.000Z", { steps: [{ label: "fetch broker e-mail", ok: true }] });
    recordIngestRunMessage(ingestRunById(quiet)!, { nowYmd: "2099-02-01" });
    expect(messagesSince()).toEqual([
      { kind: "notification", title: "Sources poll failed" },
      { kind: "log", title: "Sources poll failed" },
      { kind: "log", title: "Sources poll" },
    ]);
  });

  it("a run that failed with every step ok is a failed run: its message is the failure and it resolves nothing", () => {
    floor();
    const failed = run("nightly", "2099-03-01T01:10:00.000Z", { status: "failed", steps: [{ label: "fetch", ok: false }] });
    recordIngestRunMessage(ingestRunById(failed)!, { nowYmd: "2099-02-28" });
    const crashed = run("nightly", "2099-03-02T01:10:00.000Z", { status: "failed", exit_code: 1, steps: [{ label: "fetch", ok: true }] });
    recordIngestRunMessage(ingestRunById(crashed)!, { nowYmd: "2099-03-01" });
    // One open row, with the first failure's text kept as a log.
    expect(messagesSince()).toEqual([
      { kind: "notification", title: "Sources poll (full) failed" },
      { kind: "log", title: "Sources poll (full) failed" },
    ]);
    const open = db.prepare(`SELECT raised_count FROM app_messages WHERE id > ? AND kind = 'notification' AND resolved_at IS NULL`).all(messageFloor);
    expect(open).toEqual([{ raised_count: 2 }]);
    expect(latestRecordedIngestRun("nightly", { succeededOnly: true })?.at.toISOString()).not.toBe("2099-03-02T01:10:00.000Z");
    expect(latestRecordedIngestRun("nightly")).toMatchObject({ succeeded: false, failedLabels: ["runner exited 1 with no failed step"] });
  });

  it("names the days since the last successful nightly in a nightly's message", () => {
    floor();
    run("nightly", "2099-03-01T01:10:00.000Z", {});
    const late = run("nightly", "2099-03-05T01:10:00.000Z", { steps: [{ label: "fetch Santander", ok: true }] });
    recordIngestRunMessage(ingestRunById(late)!, { nowYmd: "2099-03-04" });
    const body = (db.prepare(`SELECT body FROM app_messages WHERE id > ?`).get(messageFloor) as { body: string }).body;
    // 2099-03-01T01:10Z is 2099-02-28 22:10 in Chile: four Chile days before 2099-03-04.
    expect(body).toContain("Last successful run was 4 day(s) ago");
  });

  it("reads a quiet failure as no failure: the previous poll is clean and names no failed label", () => {
    floor();
    const quiet: DailyRunStep = { label: "Santander promotions", ok: false, failure: "log", problems: ["wall"] };
    const poll = run("hourly", "2099-04-01T01:30:00.000Z", { status: "failed", exit_code: 1, steps: [{ label: "fetch", ok: true }, quiet] });
    recordIngestRunMessage(ingestRunById(poll)!, { nowYmd: "2099-03-31" });
    expect(latestRecordedIngestRun("hourly")).toMatchObject({ succeeded: true, failedLabels: [] });
    // The poll after it, failing for real, starts an outage again (it badges), whatever the quiet step did.
    const next = run("hourly", "2099-04-01T02:30:00.000Z", { status: "failed", exit_code: 1, steps: [{ label: "fetch", ok: false }, quiet] });
    recordIngestRunMessage(ingestRunById(next)!, { nowYmd: "2099-03-31" });
    expect(messagesSince()).toEqual([
      { kind: "log", title: "Sources poll failed" },
      { kind: "notification", title: "Sources poll failed" },
    ]);
  });

  it("notifies a step's notice once, whichever poll repeats it, and again when it is back after days without it", () => {
    floor();
    const said = (kind: "nightly" | "hourly", at: string, notices: string[]) => {
      const id = run(kind, at, { steps: [{ label: "inbox pipeline", ok: true, notices }] });
      recordIngestRunMessage(ingestRunById(id)!, { nowYmd: at.slice(0, 10) });
    };
    said("nightly", "2099-05-01T01:30:00.000Z", ["vitest: A.pdf held"]);
    said("hourly", "2099-05-01T05:30:00.000Z", ["vitest: A.pdf held", "vitest: B.pdf held"]);
    said("nightly", "2099-05-02T01:30:00.000Z", ["vitest: A.pdf held", "vitest: B.pdf held"]);
    said("nightly", "2099-05-09T01:30:00.000Z", ["vitest: A.pdf held"]);
    const notified = db.prepare(`SELECT title, body FROM app_messages WHERE id > ? AND kind = 'notification' ORDER BY id`).all(messageFloor) as { title: string; body: string }[];
    expect(notified.map((m) => [m.title, [...m.body.matchAll(/vitest: (\w)/g)].map((x) => x[1]).join("")])).toEqual([
      ["Sources poll (full) notices", "A"],
      ["Sources poll notices", "B"],
      ["Sources poll (full) notices", "A"],
    ]);
  });
});
