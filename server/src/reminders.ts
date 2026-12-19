/**
 * Dated reminders (migration 457): on its day (07:00 Chile, before the triage's 07:40 pick; a boot past the slot catches up 10
 * minutes after start) a reminder raises a «Needs attention» notification under
 * `reminder:<id>` ({@link reminderConditionKey}), open until resolved. The text is the reminder's,
 * followed by its check's state when it carries one (`reminderChecks.ts`). A `when_clear` reminder
 * whose check is already clear on its day is not raised (`outcome` = `skipped_clear`), and a raised
 * one is resolved by the first daily run that finds its check clear; a `by_hand` reminder stays open
 * until the user resolves it. A reminder is raised once: its `raised_at` keeps a restart, a resolve
 * by hand or a later day from raising it again. While it is open, a check whose state moved
 * (`check_state`: a broker's file arrived, a fact was set) notifies it again under its key, so the
 * triage looks again; a check that throws still raises the reminder, with the error as a line. Never on the demo (`REMINDERS_ENABLED`).
 * Added and listed with `npm run reminder -w nw-tracker-server` (report-first).
 */
import { insertAppMessage, openAppMessageKeys, resolveAppMessages } from "./appMessages.js";
import { chileCalendarAddDays, chileCalendarTodayYmd, dateAtTimeZoneWallClock } from "./chileDate.js";
import { serverConfig } from "./config.js";
import { db } from "./db.js";
import { assertReminderCheck, reminderCheckState, type ReminderCheckState } from "./reminderChecks.js";
import { ScheduledJob } from "./schedulerKernel.js";

export const REMINDER_CONDITION_PREFIX = "reminder:";
/** Before the triage's 07:40 pick, so a reminder raised today is investigated today. */
const REMINDER_HOUR = 7;
const BOOT_CATCH_UP_DELAY_MS = 10 * 60_000;

export type ReminderRow = {
  id: number;
  due_on: string;
  title: string;
  body: string;
  check_kind: string | null;
  check_param: string | null;
  resolve: "by_hand" | "when_clear";
  created_at: string;
  raised_at: string | null;
  outcome: "raised" | "skipped_clear" | null;
  check_state: string | null;
};

const COLUMNS = "id, due_on, title, body, check_kind, check_param, resolve, created_at, raised_at, outcome, check_state";

export function reminderConditionKey(id: number): string {
  return `${REMINDER_CONDITION_PREFIX}${id}`;
}

/** The reminder a `reminder:<id>` key names. Throws on another key or an id not on file. */
export function reminderOfKey(key: string): ReminderRow {
  const m = /^reminder:(\d+)$/.exec(key);
  if (!m) throw new Error(`${key} is not a reminder key`);
  const row = db.prepare(`SELECT ${COLUMNS} FROM reminders WHERE id = ?`).get(Number(m[1])) as ReminderRow | undefined;
  if (!row) throw new Error(`reminder ${m[1]} is not on file`);
  return row;
}

export function listReminders(): ReminderRow[] {
  return db.prepare(`SELECT ${COLUMNS} FROM reminders ORDER BY due_on, id`).all() as ReminderRow[];
}

export type NewReminder = {
  due_on: string;
  title: string;
  body: string;
  check: { kind: string; param: string } | null;
  resolve: "by_hand" | "when_clear";
};

/** Adds a reminder; throws on a check the app does not evaluate or a `when_clear` without one. */
export function addReminder(r: NewReminder): ReminderRow {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(r.due_on)) throw new Error(`due_on «${r.due_on}» is not YYYY-MM-DD`);
  if (r.title.trim() === "") throw new Error("a reminder needs a title");
  if (r.check) assertReminderCheck(r.check.kind, r.check.param);
  if (r.resolve === "when_clear" && !r.check) throw new Error("a when_clear reminder needs a check");
  const id = db
    .prepare(
      `INSERT INTO reminders (due_on, title, body, check_kind, check_param, resolve, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .run(r.due_on, r.title.trim(), r.body, r.check?.kind ?? null, r.check?.param ?? null, r.resolve, new Date().toISOString()).lastInsertRowid;
  return reminderOfKey(reminderConditionKey(Number(id)));
}

/** Removes a reminder not raised yet. Throws when it was raised (its notification is resolved, not deleted). */
export function removeReminder(id: number): ReminderRow {
  const row = reminderOfKey(reminderConditionKey(id));
  if (row.raised_at != null) throw new Error(`reminder ${id} was ${row.outcome} on ${row.raised_at}: resolve its notification instead`);
  db.prepare(`DELETE FROM reminders WHERE id = ?`).run(id);
  return row;
}

/** The notification's text: the reminder's own, then its check's state. */
export function reminderNotificationBody(r: ReminderRow, checkLines: readonly string[]): string {
  return checkLines.length === 0 ? r.body : `${r.body}\n\n${checkLines.join("\n")}`;
}

/** The check's state, or why it could not be read (the reminder is still raised, with that line). */
function checkOf(r: ReminderRow, todayYmd: string): ReminderCheckState | { error: string } | null {
  if (r.check_kind == null || r.check_param == null) return null;
  try {
    return reminderCheckState(r.check_kind, r.check_param, todayYmd);
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
}

function linesOf(check: ReminderCheckState | { error: string } | null): string[] {
  if (check == null) return [];
  return "error" in check ? [`The check could not run: ${check.error}`] : check.lines;
}

function notify(r: ReminderRow, check: ReminderCheckState | { error: string } | null, again: boolean): void {
  insertAppMessage("notification", `Reminder: ${r.title}${again ? " (changed)" : ""}`, reminderNotificationBody(r, linesOf(check)), {
    conditionKey: reminderConditionKey(r.id),
    jobId: null,
  });
}

/**
 * Today's run:
 * - each due reminder not raised yet is raised (or set aside when its `when_clear` check is clear); a
 *   check that throws still raises it, with the error as a line;
 * - each open reminder whose check moved since it was last notified (`check_state`) is notified again
 *   under its key, so the triage looks again (a broker's file arrived, a fact was set);
 * - each open `when_clear` reminder whose check is clear is resolved.
 */
export function runReminders(todayYmd = chileCalendarTodayYmd()): { raised: number[]; skipped: number[]; renotified: number[]; resolved: number[] } {
  const out = { raised: [] as number[], skipped: [] as number[], renotified: [] as number[], resolved: [] as number[] };
  const due = db.prepare(`SELECT ${COLUMNS} FROM reminders WHERE raised_at IS NULL AND due_on <= ? ORDER BY due_on, id`).all(todayYmd) as ReminderRow[];
  const mark = db.prepare(`UPDATE reminders SET raised_at = ?, outcome = ?, check_state = ? WHERE id = ? AND raised_at IS NULL`);
  const keepState = db.prepare(`UPDATE reminders SET check_state = ? WHERE id = ?`);
  const stateOf = (c: ReminderCheckState | { error: string } | null): string | null => (c == null || "error" in c ? null : c.signature);
  for (const r of due) {
    const check = checkOf(r, todayYmd);
    db.transaction(() => {
      if (r.resolve === "when_clear" && check != null && !("error" in check) && check.clear) {
        mark.run(new Date().toISOString(), "skipped_clear", stateOf(check), r.id);
        out.skipped.push(r.id);
        return;
      }
      notify(r, check, false);
      mark.run(new Date().toISOString(), "raised", stateOf(check), r.id);
      out.raised.push(r.id);
    })();
  }
  for (const key of openAppMessageKeys(REMINDER_CONDITION_PREFIX)) {
    const r = reminderOfKey(key);
    if (out.raised.includes(r.id)) continue;
    const check = checkOf(r, todayYmd);
    if (check == null || "error" in check) continue;
    if (r.resolve === "when_clear" && check.clear) {
      db.transaction(() => {
        keepState.run(check.signature, r.id);
        if (resolveAppMessages(key) > 0) out.resolved.push(r.id);
      })();
      continue;
    }
    if (check.signature !== r.check_state) {
      db.transaction(() => {
        notify(r, check, true);
        keepState.run(check.signature, r.id);
      })();
      out.renotified.push(r.id);
    }
  }
  return out;
}

/** When the run next happens: today's slot while ahead; past it, at once (not before `earliestMs`) when today's run has not happened; else tomorrow's slot. */
export function nextReminderRunAtMs(input: { nowMs: number; todayYmd: string; lastRunYmd: string | null; earliestMs: number }): number {
  const slot = (ymd: string) => dateAtTimeZoneWallClock(ymd, REMINDER_HOUR, 0, "America/Santiago").getTime();
  const todaySlot = slot(input.todayYmd);
  if (input.nowMs < todaySlot) return todaySlot;
  if (input.lastRunYmd !== input.todayYmd) return Math.max(input.nowMs, input.earliestMs);
  return slot(chileCalendarAddDays(input.todayYmd, 1));
}

let lastRunYmd: string | null = null;
let startedAtMs = 0;

const remindersJob = new ScheduledJob({
  name: "reminders",
  enabled: () => serverConfig().reminders,
  next: (nowMs) => nextReminderRunAtMs({ nowMs, todayYmd: chileCalendarTodayYmd(), lastRunYmd, earliestMs: startedAtMs + BOOT_CATCH_UP_DELAY_MS }),
  run: async () => {
    const today = chileCalendarTodayYmd();
    // Set first: a run that throws waits for tomorrow's slot (the kernel's streak reports it).
    lastRunYmd = today;
    const r = runReminders(today);
    if (r.raised.length + r.skipped.length + r.renotified.length + r.resolved.length > 0) {
      console.log(`reminders: raised ${r.raised.length}, set aside (clear) ${r.skipped.length}, notified again ${r.renotified.length}, resolved ${r.resolved.length}`);
    }
    return "ok";
  },
});

export function startReminders(): void {
  if (remindersJob.isEnabled) return;
  if (!serverConfig().reminders) {
    console.log("reminders: disabled (REMINDERS_ENABLED=0, background jobs off, or the demo)");
    return;
  }
  startedAtMs = Date.now();
  remindersJob.start();
}
