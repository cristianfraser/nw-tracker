/**
 * The notify policy of every check that holds a figure a source states against the app's own
 * (broker cash and shares, the AFC balance, Fintual's goal shares, the lender's balance): one
 * differing read proves nothing — the source may lead the app by a mail, a cuota or a day — so a
 * difference notifies once it stood for {@link DIFFERENCE_NOTIFY_STREAK} reads in a row unchanged
 * (under its condition key, once per difference), and a read that agrees resolves it. A difference
 * that keeps changing is in every read's verdict but notifies only when it settles.
 */
import { insertAppMessage, resolveAppMessages } from "./appMessages.js";
import { db } from "./db.js";

/** Reads in a row with one unchanged difference before it notifies. */
export const DIFFERENCE_NOTIFY_STREAK = 2;

type PreviousVerdict = { status: string; diff: number; streak: number } | null;

/**
 * The streak a verdict continues: 0 when it agrees, the previous read's streak + 1 when that read
 * differed by the same difference (`same`, exact by default), else 1.
 */
export function nextMismatchStreak(
  diff: number,
  previous: PreviousVerdict,
  same: (current: number, previous: number) => boolean = (a, b) => a === b
): number {
  if (diff === 0) return 0;
  return previous != null && previous.status === "mismatch" && same(diff, previous.diff) ? previous.streak + 1 : 1;
}

/**
 * Resolves the condition when the read agrees, raises it on the read that completes the streak.
 * `message` is built only when it is raised.
 */
export function settleDifference(
  conditionKey: string,
  verdict: { status: "ok" | "mismatch"; streak: number },
  message: () => { title: string; body: string }
): { notified: boolean; resolved: number } {
  if (verdict.status === "ok") return { notified: false, resolved: resolveAppMessages(conditionKey) };
  if (verdict.streak !== DIFFERENCE_NOTIFY_STREAK) return { notified: false, resolved: 0 };
  const { title, body } = message();
  insertAppMessage("notification", title, body, { conditionKey });
  return { notified: true, resolved: 0 };
}

/**
 * {@link settleDifference} for a check with no reads table of its own (the identity checks): the
 * streak is kept in `identity_check_streaks`, so a restart continues it. `signature` is what
 * differs, to the coin, empty when the check agrees. With `countedOn` the streak counts Chile days:
 * the same difference seen again on a day already counted changes nothing.
 */
export function settleStoredStreak(
  conditionKey: string,
  signature: string,
  message: () => { title: string; body: string },
  countedOn: string | null = null
): { streak: number; notified: boolean; resolved: number } {
  return db.transaction(() => {
    const prior = db
      .prepare(`SELECT signature, streak, counted_on FROM identity_check_streaks WHERE condition_key = ?`)
      .get(conditionKey) as { signature: string; streak: number; counted_on: string | null } | undefined;
    const same = signature !== "" && prior?.signature === signature;
    if (same && countedOn != null && prior.counted_on === countedOn) return { streak: prior.streak, notified: false, resolved: 0 };
    const streak = signature === "" ? 0 : same ? prior.streak + 1 : 1;
    db.prepare(
      `INSERT INTO identity_check_streaks (condition_key, signature, streak, counted_on) VALUES (?, ?, ?, ?)
       ON CONFLICT (condition_key) DO UPDATE SET signature = excluded.signature, streak = excluded.streak, counted_on = excluded.counted_on`
    ).run(conditionKey, signature, streak, countedOn);
    return { streak, ...settleDifference(conditionKey, { status: signature === "" ? "ok" : "mismatch", streak }, message) };
  })();
}
