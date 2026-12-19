/**
 * Dated reminders: raised once on their day under `reminder:<id>`, never again after a resolve by
 * hand, a `when_clear` reminder set aside or resolved by its check. Synthetic reminders (titled
 * `vitest-reminder`), removed with their notifications afterwards.
 */
import { afterAll, describe, expect, it } from "vitest";
import type { Dj1929Payload } from "nw-tracker-contracts/dto";
import { resolveAppMessagesByHand } from "./appMessages.js";
import { parseServerConfig } from "./config.js";
import { db } from "./db.js";
import { dj1929ReadingClear, reminderCheckState } from "./reminderChecks.js";
import { addReminder, nextReminderRunAtMs, reminderConditionKey, reminderOfKey, removeReminder, runReminders } from "./reminders.js";

const TITLE = "vitest-reminder";

function messagesOf(id: number): { title: string; body: string; resolved_at: string | null }[] {
  return db
    .prepare(`SELECT title, body, resolved_at FROM app_messages WHERE condition_key = ? ORDER BY id`)
    .all(reminderConditionKey(id)) as { title: string; body: string; resolved_at: string | null }[];
}

afterAll(() => {
  const ids = (db.prepare(`SELECT id FROM reminders WHERE title LIKE ?`).all(`${TITLE}%`) as { id: number }[]).map((r) => r.id);
  for (const id of ids) db.prepare(`DELETE FROM app_messages WHERE condition_key = ?`).run(reminderConditionKey(id));
  db.prepare(`DELETE FROM reminders WHERE title LIKE ?`).run(`${TITLE}%`);
});

describe("runReminders", () => {
  it("raises a reminder on its day, once, and never again after a resolve by hand", () => {
    const r = addReminder({ due_on: "2036-03-01", title: `${TITLE} plain`, body: "Look at the files.", check: null, resolve: "by_hand" });
    expect(runReminders("2036-02-28").raised).not.toContain(r.id);
    expect(messagesOf(r.id)).toEqual([]);

    expect(runReminders("2036-03-01").raised).toContain(r.id);
    expect(messagesOf(r.id)).toEqual([{ title: `Reminder: ${TITLE} plain`, body: "Look at the files.", resolved_at: null }]);
    expect(reminderOfKey(reminderConditionKey(r.id)).outcome).toBe("raised");

    expect(runReminders("2036-03-02").raised).not.toContain(r.id);
    resolveAppMessagesByHand(reminderConditionKey(r.id));
    runReminders("2036-03-03");
    expect(messagesOf(r.id)).toHaveLength(1);
    expect(() => removeReminder(r.id)).toThrow(/was raised on/);
  });

  it("raises a late reminder on the first run after its day", () => {
    const r = addReminder({ due_on: "2036-01-10", title: `${TITLE} late`, body: "", check: null, resolve: "by_hand" });
    expect(runReminders("2036-04-01").raised).toContain(r.id);
  });

  it("states the check's lines, and a when_clear reminder follows its check", () => {
    const state = reminderCheckState("dj1929", "2026", "2036-03-01");
    const r = addReminder({ due_on: "2036-03-01", title: `${TITLE} check`, body: "Go over it.", check: { kind: "dj1929", param: "2026" }, resolve: "when_clear" });
    const out = runReminders("2036-03-01");
    if (state.clear) {
      expect(out.skipped).toContain(r.id);
      expect(messagesOf(r.id)).toEqual([]);
    } else {
      expect(out.raised).toContain(r.id);
      expect(messagesOf(r.id)[0]?.body).toBe(`Go over it.\n\n${state.lines.join("\n")}`);
    }
    expect(state.lines.some((l) => l.startsWith("fintual's DJ 1929 file for AT2026:"))).toBe(true);
  });

  it("notifies an open reminder again when its check moves, and raises one whose check throws", () => {
    const r = addReminder({ due_on: "2036-03-01", title: `${TITLE} moves`, body: "Watch it.", check: { kind: "dj1929", param: "2026" }, resolve: "by_hand" });
    runReminders("2036-03-01");
    expect(messagesOf(r.id)).toHaveLength(1);
    expect(runReminders("2036-03-02").renotified).not.toContain(r.id);
    db.prepare(`UPDATE reminders SET check_state = 'stale' WHERE id = ?`).run(r.id);
    expect(runReminders("2036-03-03").renotified).toContain(r.id);
    const msgs = messagesOf(r.id);
    expect(msgs).toHaveLength(2);
    expect(msgs[1]?.title).toBe(`Reminder: ${TITLE} moves (changed)`);

    const id = Number(
      db
        .prepare(`INSERT INTO reminders (due_on, title, body, check_kind, check_param, resolve, created_at) VALUES ('2036-03-01', ?, 'x', 'dj1929', 'nope', 'by_hand', '2036-01-01')`)
        .run(`${TITLE} throws`).lastInsertRowid
    );
    expect(runReminders("2036-03-04").raised).toContain(id);
    expect(messagesOf(id)[0]?.body).toContain("The check could not run: reminder check dj1929: «nope» is not an año tributario");
  });

  it("refuses a check it does not evaluate, and a when_clear reminder without a check", () => {
    expect(() => addReminder({ due_on: "2036-03-01", title: `${TITLE} bad`, body: "", check: { kind: "nope", param: "1" }, resolve: "by_hand" })).toThrow(/unknown kind/);
    expect(() => addReminder({ due_on: "2036-03-01", title: `${TITLE} bad`, body: "", check: { kind: "dj1929", param: "x" }, resolve: "by_hand" })).toThrow(/año tributario/);
    expect(() => addReminder({ due_on: "2036-03-01", title: `${TITLE} bad`, body: "", check: null, resolve: "when_clear" })).toThrow(/needs a check/);
  });
});

describe("dj1929ReadingClear", () => {
  const base = { status: "built", provisional: false, brokers: [] } as unknown as Dj1929Payload;
  it("is clear only for a built closed year whose files do not differ", () => {
    expect(dj1929ReadingClear(base)).toBe(true);
    expect(dj1929ReadingClear({ ...base, provisional: true })).toBe(false);
    expect(dj1929ReadingClear({ ...base, status: "blocked" })).toBe(false);
    expect(dj1929ReadingClear({ ...base, brokers: [{ status: "differs" }] } as unknown as Dj1929Payload)).toBe(false);
    expect(dj1929ReadingClear({ ...base, brokers: [{ status: "agrees" }, { status: "not_compared" }] } as unknown as Dj1929Payload)).toBe(true);
  });
});

describe("nextReminderRunAtMs and the flag", () => {
  it("runs at 07:00 Chile, catches up once past it, else tomorrow", () => {
    const nine = Date.parse("2036-03-01T10:00:00Z"); // 07:00 Chile (UTC−3 in March)
    expect(nextReminderRunAtMs({ nowMs: nine - 1000, todayYmd: "2036-03-01", lastRunYmd: null, earliestMs: 0 })).toBe(nine);
    expect(nextReminderRunAtMs({ nowMs: nine + 1000, todayYmd: "2036-03-01", lastRunYmd: null, earliestMs: 0 })).toBe(nine + 1000);
    expect(nextReminderRunAtMs({ nowMs: nine + 1000, todayYmd: "2036-03-01", lastRunYmd: "2036-03-01", earliestMs: 0 })).toBe(nine + 86_400_000);
  });
  it("is on by default, off with background jobs off and on the demo", () => {
    expect(parseServerConfig({}).reminders).toBe(true);
    expect(parseServerConfig({ BACKGROUND_JOBS_ENABLED: "0" }).reminders).toBe(false);
    expect(parseServerConfig({ DEMO_MODE: "1", REMINDERS_ENABLED: "1" }).reminders).toBe(false);
  });
});
