/**
 * Dated reminders (`reminders.ts`, migration 457): each raises a «Needs attention» notification on
 * its day, open until resolved. Report-first: without --apply it prints what it would do and rolls
 * back. With no arguments it lists the reminders.
 *
 *   npm run reminder -w nw-tracker-server
 *   npm run reminder -w nw-tracker-server -- --add --on=YYYY-MM-DD --title="..." [--text="..."] [--check=dj1929:<año tributario>] [--resolve=when_clear] [--apply]
 *   npm run reminder -w nw-tracker-server -- --remove=<id> [--apply]
 *
 * `--check` adds the check's state to the notification (`reminderChecks.ts`); `--resolve=when_clear`
 * (needs a check) skips the reminder when the check is clear on its day and resolves it once clear.
 */
import { db } from "../src/db.js";
import { addReminder, listReminders, removeReminder, type ReminderRow } from "../src/reminders.js";

function arg(name: string): string | undefined {
  const p = process.argv.find((a) => a.startsWith(`--${name}=`));
  return p ? p.slice(name.length + 3) : undefined;
}

class Rollback extends Error {}

function show(r: ReminderRow): string {
  const check = r.check_kind ? ` · check ${r.check_kind}:${r.check_param} (${r.resolve})` : "";
  const state = r.raised_at ? ` · ${r.outcome} ${r.raised_at.slice(0, 10)}` : "";
  return `#${r.id} ${r.due_on} «${r.title}»${check}${state}`;
}

function inTransaction<T>(apply: boolean, fn: () => T): T {
  let out: T | undefined;
  try {
    db.transaction(() => {
      out = fn();
      if (!apply) throw new Rollback();
    })();
  } catch (e) {
    if (!(e instanceof Rollback)) throw e;
  }
  if (out === undefined) throw new Error("nothing done");
  return out;
}

function main(): void {
  const apply = process.argv.includes("--apply");
  const prefix = apply ? "" : "[report only] ";
  const remove = arg("remove");
  if (remove != null) {
    const r = inTransaction(apply, () => removeReminder(Number(remove)));
    console.log(`${prefix}removed ${show(r)}`);
  } else if (process.argv.includes("--add")) {
    const on = arg("on");
    const title = arg("title");
    if (!on || !title) throw new Error('usage: --add --on=YYYY-MM-DD --title="..." [--text="..."] [--check=dj1929:<year>] [--resolve=when_clear] [--apply]');
    const checkArg = arg("check");
    const check = checkArg ? { kind: checkArg.split(":")[0] ?? "", param: checkArg.split(":").slice(1).join(":") } : null;
    const resolve = arg("resolve") ?? "by_hand";
    if (resolve !== "by_hand" && resolve !== "when_clear") throw new Error("--resolve is by_hand or when_clear");
    const r = inTransaction(apply, () => addReminder({ due_on: on, title, body: arg("text") ?? "", check, resolve }));
    console.log(`${prefix}added ${show(r)}`);
  } else {
    const all = listReminders();
    if (all.length === 0) console.log("No reminders.");
    for (const r of all) console.log(`  ${show(r)}`);
    return;
  }
  if (!apply) console.log("Re-run with --apply to write.");
}

main();
