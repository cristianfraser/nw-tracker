import { afterEach, describe, expect, it } from "vitest";
import { db } from "./db.js";
import {
  DAILY_POLL_FAILED_TITLE,
  DAILY_POLL_MESSAGE_TITLE,
  DAILY_POLL_NOTICES_TITLE,
  HOURLY_POLL_FAILED_TITLE,
  HOURLY_POLL_MESSAGE_TITLE,
  HOURLY_POLL_NOTICES_TITLE,
  HOURLY_RUN_CONDITION_KEY,
  NIGHTLY_RUN_CONDITION_KEY,
  formatDailyRunBody,
  recordDailyRun,
  recordHourlyEmailRun,
  staleDailyRunDays,
  type DailyRunStep,
  type PreviousRun,
} from "./dailyRunLog.js";

/** Every message this file writes, deleted after each test. */
const written: number[] = [];
const track = <T extends { message_id: number | null; notice_message_id?: number | null }>(r: T): T => {
  for (const id of [r.message_id, r.notice_message_id ?? null]) if (id != null) written.push(id);
  return r;
};

const resolvedAt = (id: number | null) =>
  (db.prepare(`SELECT resolved_at FROM app_messages WHERE id = ?`).get(id) as { resolved_at: string | null }).resolved_at;

const kindAndTitle = (id: number | null) =>
  db.prepare(`SELECT kind, title FROM app_messages WHERE id = ?`).get(id) as { kind: string; title: string };

/** 2026-08-06 22:10 Chile = 2026-08-07 02:10 UTC. */
const LAST_NIGHT = new Date("2026-08-07T02:10:10Z");

const daily = (steps: DailyRunStep[], lastSuccessAt: Date | null = LAST_NIGHT) => track(recordDailyRun(steps, { lastSuccessAt }));

const failedPoll = (labels: string[], at = LAST_NIGHT): PreviousRun => ({ at, succeeded: false, failedLabels: labels });
const cleanPoll: PreviousRun = { at: LAST_NIGHT, succeeded: true, failedLabels: [] };

const hourly = (steps: DailyRunStep[], opts: { activity?: boolean; previous?: PreviousRun | null; nowYmd?: string } = {}) =>
  track(recordHourlyEmailRun(steps, { activity: opts.activity ?? false, previous: opts.previous ?? null, nowYmd: opts.nowYmd ?? "2026-08-06" }));

afterEach(() => {
  if (written.length) db.prepare(`DELETE FROM app_messages WHERE id IN (${written.map(() => "?").join(",")})`).run(...written);
  written.length = 0;
});

/**
 * The daily run is fail-soft by design, so its outcome has to be recorded somewhere a human
 * actually looks — otherwise a broken fetch is invisible.
 */
describe("recordDailyRun", () => {
  it("logs a clean run and notifies on a failed one", () => {
    const clean = daily([
      { label: "fetch Santander", ok: true, seconds: 41 },
      { label: "inbox pipeline", ok: true, seconds: 12 },
    ]);
    expect(clean.ok).toBe(true);
    expect(kindAndTitle(clean.message_id)).toEqual({ kind: "log", title: DAILY_POLL_MESSAGE_TITLE });

    const broken = daily([
      { label: "fetch Santander", ok: false, seconds: 3 },
      { label: "inbox pipeline", ok: true, seconds: 12 },
    ]);
    expect(broken.ok).toBe(false);
    const row = db
      .prepare(`SELECT kind, title, read_at, condition_key, resolved_at FROM app_messages WHERE id = ?`)
      .get(broken.message_id) as { kind: string; title: string; read_at: string | null; condition_key: string; resolved_at: string | null };
    // `notification` + unread + open is what puts a badge in the app.
    expect(row).toEqual({ kind: "notification", title: DAILY_POLL_FAILED_TITLE, read_at: null, condition_key: NIGHTLY_RUN_CONDITION_KEY, resolved_at: null });
    expect(broken.body).toMatch(/1 of 2 step\(s\) FAILED: fetch Santander/);
  });

  it("records an empty step list as a failed run, never as «all ok»", () => {
    // A runner killed during its first step reaches its EXIT trap with nothing recorded.
    const killed = daily([]);
    expect(killed.ok).toBe(false);
    expect(kindAndTitle(killed.message_id)).toEqual({ kind: "notification", title: DAILY_POLL_FAILED_TITLE });
    expect(killed.body).toMatch(/No step completed/);
  });

  it("names every step and its duration, and a failed step's problems under it", () => {
    const body = formatDailyRunBody(
      [
        { label: "fetch Santander", ok: true, seconds: 41.4 },
        { label: "Fintual e-mail movements (apply)", ok: false, seconds: 3, problems: ["2026-11-19 buy 50 USD: cannot tell which holding"] },
      ],
      LAST_NIGHT
    );
    expect(body).toContain("ok    fetch Santander (41s)");
    expect(body).toContain("FAIL  Fintual e-mail movements (apply) (3s)\n        2026-11-19 buy 50 USD: cannot tell which holding");
  });

  it("logs a clean run with a notice, the notices under their step, and notifies what no recent run said on its own", () => {
    const held = "Not fetched: DOC-1_2.pdf is over the 25 MB bound of a mail under an unknown subject";
    const r = daily([
      { label: "fetch Santander", ok: true, seconds: 41 },
      { label: "inbox pipeline", ok: true, seconds: 12, notices: [held] },
    ]);
    expect(r).toMatchObject({ ok: true, kind: "log" });
    expect(kindAndTitle(r.message_id)).toEqual({ kind: "log", title: DAILY_POLL_MESSAGE_TITLE });
    expect(kindAndTitle(r.notice_message_id)).toEqual({ kind: "notification", title: DAILY_POLL_NOTICES_TITLE });
    expect(r.body).toContain("2 step(s), all ok. 1 notice(s).");
    expect(r.body).toContain(`ok    inbox pipeline (12s)\n        notice: ${held}`);
    // A line that is only logged is in the report and asks nobody for anything.
    const logged = daily([{ label: "Ledger integrity", ok: true, seconds: 3, logged: ["Units below zero"] }]);
    expect(logged).toMatchObject({ kind: "log", notice_message_id: null });
    expect(logged.body).toContain("        logged: Units below zero");
  });

  it("lists a failed run's notices beside its problems", () => {
    const r = daily([
      { label: "fetch Santander", ok: false, seconds: 3, problems: ["login rejected"] },
      { label: "inbox pipeline", ok: true, seconds: 12, notices: ["Not fetched: A.pdf is over the 25 MB bound", "Not fetched: B.pdf is over the 25 MB bound"] },
    ]);
    expect(r.kind).toBe("notification");
    expect(r.body).toMatch(/^1 of 2 step\(s\) FAILED: fetch Santander\. 2 notice\(s\)\./);
    expect(r.body).toContain("FAIL  fetch Santander (3s)\n        login rejected");
    expect(r.body).toContain("        notice: Not fetched: A.pdf is over the 25 MB bound\n        notice: Not fetched: B.pdf is over the 25 MB bound");
  });

  it("names a step the runner killed at its time limit", () => {
    const r = daily([
      { label: "fetch Santander", ok: false, seconds: 600, problems: ["timed out after 10 min"], timed_out: true },
      { label: "inbox pipeline", ok: true, seconds: 12 },
    ]);
    expect(r.body).toMatch(/^1 of 2 step\(s\) FAILED: fetch Santander\. Timed out: fetch Santander\./);
    expect(r.body).toContain("FAIL  fetch Santander (600s)\n        timed out after 10 min");
  });

  it("reports the gap when nightly runs were missed, in Chile days", () => {
    expect(staleDailyRunDays(null)).toBeNull();
    expect(formatDailyRunBody([{ label: "x", ok: true }], null)).toContain("First recorded run.");
    // Last night's run (stored as the next UTC day) is one day stale today, not zero.
    expect(staleDailyRunDays(LAST_NIGHT, "2026-08-07")).toBe(1);
    expect(staleDailyRunDays(LAST_NIGHT, "2026-08-06")).toBe(0);
    expect(staleDailyRunDays(LAST_NIGHT, "2026-08-10")).toBe(4);
    expect(formatDailyRunBody([{ label: "x", ok: true }], LAST_NIGHT, "2026-08-10")).toContain("Last successful run was 4 day(s) ago");
  });

  it("keeps a failed run open until a clean run resolves it; the clean run is a log", () => {
    const failed = daily([{ label: "fetch Santander", ok: false, seconds: 2222 }]);
    const again = daily([{ label: "fetch Santander", ok: false, seconds: 2000 }]);
    expect(resolvedAt(failed.message_id)).toBeNull();
    const clean = daily([{ label: "fetch Santander", ok: true, seconds: 450 }]);
    expect(clean).toMatchObject({ ok: true, kind: "log" });
    expect(resolvedAt(failed.message_id)).not.toBeNull();
    expect(resolvedAt(again.message_id)).not.toBeNull();
    const row = db.prepare(`SELECT title, condition_key FROM app_messages WHERE id = ?`).get(clean.message_id);
    expect(row).toEqual({ title: DAILY_POLL_MESSAGE_TITLE, condition_key: null });
  });
});

describe("recordHourlyEmailRun", () => {
  it("records nothing for a quiet success", () => {
    const r = hourly([{ label: "fetch broker e-mail", ok: true, seconds: 5 }], { previous: cleanPoll });
    expect(r).toMatchObject({ ok: true, recorded: false, message_id: null });
  });

  it("records a log row when the run had activity", () => {
    const r = hourly([{ label: "Lider boletas import", ok: true, seconds: 2 }], { activity: true, previous: cleanPoll });
    expect(r.recorded).toBe(true);
    expect(kindAndTitle(r.message_id)).toEqual({ kind: "log", title: HOURLY_POLL_MESSAGE_TITLE });
  });

  it("records a quiet poll with a notice as a log, and notifies the notice on its own", () => {
    const r = hourly([{ label: "inbox pipeline", ok: true, seconds: 4, notices: ["Not fetched: A.pdf is over the 25 MB bound"] }], { previous: cleanPoll });
    expect(r).toMatchObject({ recorded: true, kind: "log" });
    expect(kindAndTitle(r.message_id)).toEqual({ kind: "log", title: HOURLY_POLL_MESSAGE_TITLE });
    expect(r.body).toContain("        notice: Not fetched: A.pdf is over the 25 MB bound");
    expect(kindAndTitle(r.notice_message_id)).toEqual({ kind: "notification", title: HOURLY_POLL_NOTICES_TITLE });
  });

  it("a notice on a failed poll the rule only logs reaches the user as its own notification", () => {
    const withNotice = hourly(
      [
        { label: "fetch broker e-mail", ok: false },
        { label: "inbox pipeline", ok: true, notices: ["Not fetched: A.pdf is over the 25 MB bound"] },
      ],
      { activity: true, previous: failedPoll(["fetch broker e-mail"]) }
    );
    // The failure keeps the rule's decision: a continuing outage logs…
    expect(kindAndTitle(withNotice.message_id)).toEqual({ kind: "log", title: HOURLY_POLL_FAILED_TITLE });
    // …and the notice is its own notification.
    const notice = db.prepare(`SELECT kind, body FROM app_messages WHERE id = ?`).get(withNotice.notice_message_id) as { kind: string; body: string };
    expect(notice.kind).toBe("notification");
    expect(notice.body).toContain("inbox pipeline\n        Not fetched: A.pdf is over the 25 MB bound");
  });

  it("a badged failure carries its notices itself", () => {
    const r = hourly(
      [
        { label: "fetch broker e-mail", ok: false },
        { label: "inbox pipeline", ok: true, notices: ["Not fetched: A.pdf is over the 25 MB bound"] },
      ],
      { previous: cleanPoll }
    );
    expect(r.kind).toBe("notification");
    expect(r.notice_message_id).toBeNull();
    expect(r.body).toContain("notice: Not fetched: A.pdf is over the 25 MB bound");
  });

  it("badges a failure that starts an outage, a newly failing step, and the first failure of a Chile day", () => {
    const fails = (labels: string[]): DailyRunStep[] => labels.map((label) => ({ label, ok: false }));
    // No previous poll, or a clean one: an outage starts.
    expect(hourly(fails(["fetch broker e-mail"]), { previous: null }).kind).toBe("notification");
    expect(hourly(fails(["fetch broker e-mail"]), { previous: cleanPoll }).kind).toBe("notification");
    // The same steps failing again the same Chile day only log.
    expect(hourly(fails(["fetch broker e-mail"]), { previous: failedPoll(["fetch broker e-mail"]) }).kind).toBe("log");
    // A step that was not failing before badges; fewer failing steps do not.
    expect(hourly(fails(["fetch broker e-mail", "Santander balance poll"]), { previous: failedPoll(["fetch broker e-mail"]) }).kind).toBe(
      "notification"
    );
    expect(hourly(fails(["Santander balance poll"]), { previous: failedPoll(["fetch broker e-mail", "Santander balance poll"]) }).kind).toBe(
      "log"
    );
    // A new Chile day badges again (the previous failure was on 2026-08-06, Chile).
    expect(hourly(fails(["fetch broker e-mail"]), { previous: failedPoll(["fetch broker e-mail"]), nowYmd: "2026-08-07" }).kind).toBe(
      "notification"
    );
  });

  it("keys only a badging failure: an unbadged one is a keyless log", () => {
    const unbadged = hourly([{ label: "fetch broker e-mail", ok: false }], { previous: failedPoll(["fetch broker e-mail"]) });
    expect(unbadged.kind).toBe("log");
    const row = db.prepare(`SELECT condition_key FROM app_messages WHERE id = ?`).get(unbadged.message_id) as { condition_key: string | null };
    expect(row.condition_key).toBeNull();
  });

  it("records a quiet success after a failed poll as a log that resolves the outage's notification", () => {
    const failed = hourly([{ label: "fetch broker e-mail", ok: false }], { previous: cleanPoll });
    const keyed = db.prepare(`SELECT condition_key FROM app_messages WHERE id = ?`).get(failed.message_id) as { condition_key: string };
    expect(keyed.condition_key).toBe(HOURLY_RUN_CONDITION_KEY);
    const ended = hourly([{ label: "fetch broker e-mail", ok: true, seconds: 5 }], { previous: failedPoll(["fetch broker e-mail"]) });
    // Recorded although quiet, so the Activity page shows the outage ended.
    expect(ended.recorded).toBe(true);
    expect(kindAndTitle(ended.message_id)).toEqual({ kind: "log", title: HOURLY_POLL_MESSAGE_TITLE });
    expect(resolvedAt(failed.message_id)).not.toBeNull();
  });

  describe("quiet failures (a step whose atom declares `failure: log`)", () => {
    const quiet: DailyRunStep = { label: "Santander promotions", ok: false, failure: "log", problems: ["the promotion page does not look like the bank's"] };
    const fetchFails: DailyRunStep = { label: "fetch broker e-mail", ok: false };
    const keyOf = (id: number | null) => (db.prepare(`SELECT condition_key FROM app_messages WHERE id = ?`).get(id) as { condition_key: string | null }).condition_key;

    it("a poll whose only failure is quiet is a keyless log, still titled failed and listing the failure", () => {
      for (const previous of [null, cleanPoll]) {
        const r = hourly([quiet, { label: "fetch broker e-mail", ok: true, seconds: 5 }], { previous });
        expect(r).toMatchObject({ ok: false, recorded: true, kind: "log" });
        expect(kindAndTitle(r.message_id)).toEqual({ kind: "log", title: HOURLY_POLL_FAILED_TITLE });
        expect(keyOf(r.message_id)).toBeNull();
        expect(r.body).toContain("FAIL  Santander promotions");
        expect(r.body).toContain("does not look like the bank's");
      }
    });

    it("never badges alongside a failure the rule only logs, and a loud failure still badges", () => {
      expect(hourly([fetchFails, quiet], { previous: failedPoll(["fetch broker e-mail"]) }).kind).toBe("log");
      expect(hourly([fetchFails, quiet], { previous: cleanPoll }).kind).toBe("notification");
    });

    it("is no failing label: a quiet step failing newly does not re-badge an ongoing outage", () => {
      // The previous poll (as `asPreviousRun` reads it) lists loud labels only; this poll adds a quiet one.
      const r = hourly([fetchFails, quiet], { previous: failedPoll(["fetch broker e-mail"]) });
      expect(kindAndTitle(r.message_id).kind).toBe("log");
    });

    it("resolves the hourly outage's notification, like a clean poll", () => {
      const failed = hourly([fetchFails], { previous: cleanPoll });
      expect(failed.kind).toBe("notification");
      expect(resolvedAt(failed.message_id)).toBeNull();
      hourly([{ label: "fetch broker e-mail", ok: true }, quiet], { previous: failedPoll(["fetch broker e-mail"]) });
      expect(resolvedAt(failed.message_id)).not.toBeNull();
    });

    it("a poll with no step at all is still a failure that resolves nothing", () => {
      const failed = hourly([fetchFails], { previous: cleanPoll });
      hourly([], { previous: failedPoll(["fetch broker e-mail"]) });
      expect(resolvedAt(failed.message_id)).toBeNull();
    });

    it("a notice on a quiet-failed poll rides in its own notification", () => {
      const r = hourly([quiet, { label: "inbox pipeline", ok: true, notices: ["Not fetched: A.pdf is over the 25 MB bound"] }], { previous: cleanPoll });
      expect(kindAndTitle(r.message_id)).toEqual({ kind: "log", title: HOURLY_POLL_FAILED_TITLE });
      expect(kindAndTitle(r.notice_message_id)).toEqual({ kind: "notification", title: HOURLY_POLL_NOTICES_TITLE });
    });

    it("the nightly rule is the same: only quiet failures log under the failed title and resolve the key", () => {
      const failed = daily([{ label: "fetch Santander", ok: false }]);
      expect(kindAndTitle(failed.message_id)).toEqual({ kind: "notification", title: DAILY_POLL_FAILED_TITLE });
      const r = daily([quiet, { label: "fetch Santander", ok: true }]);
      expect(r.ok).toBe(false);
      expect(kindAndTitle(r.message_id)).toEqual({ kind: "log", title: DAILY_POLL_FAILED_TITLE });
      expect(keyOf(r.message_id)).toBeNull();
      expect(resolvedAt(failed.message_id)).not.toBeNull();
      expect(daily([quiet, { label: "fetch Santander", ok: false }]).kind).toBe("notification");
    });
  });
});
