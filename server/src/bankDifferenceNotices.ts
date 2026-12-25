/**
 * When the two bank checks (a card's cupo, a deposit account's balance) notify. The condition,
 * `bank-cupo:` / `bank-balance:` per account and currency, always states where things stand; what is
 * held back is the unread notification:
 *
 * - at most one per account per Chile day and family, stating the account as it stands. While that
 *   day's notification is unread, a later change that day is written into it; once read, the change
 *   is notified by the first check of a later day. The day is the bank's observation's;
 * - none while the difference is the one last notified;
 * - once when it ends, if it lasted past the day it was notified on. One that ends that same day is
 *   only resolved: the unread notification goes with it.
 *
 * Where no notification is due, a condition that opens is written already read. A condition resolved
 * by hand stays so while its difference is the same. `bank_difference_notices` holds what stands and
 * what was notified.
 */
import { insertAppMessage, raiseConditionOnce, resolveAppMessages } from "./appMessages.js";
import { db } from "./db.js";
import { roundToMinorIn } from "./displayUnits.js";

export type BankDifferenceFamily = "cupo" | "balance";

/** The notification a balance that stays off after its movements were read raises. */
const DIFFERS_TITLE = "Bank balance differs from the app";
const ENDED_TITLE = "Bank balance difference ended";

const CONDITION_PREFIX: Readonly<Record<BankDifferenceFamily, string>> = { cupo: "bank-cupo", balance: "bank-balance" };

export function bankDifferenceConditionKey(family: BankDifferenceFamily, accountId: number, currency: string): string {
  return `${CONDITION_PREFIX[family]}:${accountId}:${currency}`;
}

/** One verdict of a check: a comparable one (an indeterminate verdict says nothing either way). */
export type BankDifferenceReading = {
  account_id: number;
  currency: string;
  /** The Chile day of the bank's observation. */
  day: string;
  status: "ok" | "mismatch";
  /** App minus bank. */
  diff: number;
  /** Judged by this run: only such a mismatch moves what stands (an older one may be explained since). */
  fresh: boolean;
};

type NoticeRow = {
  currency: string;
  standing_diff_minor: number | null;
  told_diff_minor: number | null;
  opened_on: string | null;
  told_on: string | null;
  cleared_on: string | null;
};

function noticeRows(family: BankDifferenceFamily, accountId: number): Map<string, NoticeRow> {
  const rows = db
    .prepare(
      `SELECT currency, standing_diff_minor, told_diff_minor, opened_on, told_on, cleared_on
       FROM bank_difference_notices WHERE family = ? AND account_id = ? ORDER BY currency`
    )
    .all(family, accountId) as NoticeRow[];
  return new Map(rows.map((r) => [r.currency, r]));
}

function saveNoticeRow(family: BankDifferenceFamily, accountId: number, r: NoticeRow): void {
  db.prepare(
    `INSERT INTO bank_difference_notices
       (family, account_id, currency, standing_diff_minor, told_diff_minor, opened_on, told_on, cleared_on)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (family, account_id, currency) DO UPDATE SET
       standing_diff_minor = excluded.standing_diff_minor, told_diff_minor = excluded.told_diff_minor,
       opened_on = excluded.opened_on, told_on = excluded.told_on, cleared_on = excluded.cleared_on`
  ).run(family, accountId, r.currency, r.standing_diff_minor, r.told_diff_minor, r.opened_on, r.told_on, r.cleared_on);
}

/** Whether the condition's latest notification is open, was resolved by hand, or neither. */
function conditionState(key: string): "open" | "by_hand" | "none" {
  const latest = db
    .prepare(
      `SELECT resolved_at, resolved_by FROM app_messages
       WHERE kind = 'notification' AND condition_key = ? ORDER BY id DESC LIMIT 1`
    )
    .get(key) as { resolved_at: string | null; resolved_by: string | null } | undefined;
  if (!latest) return "none";
  if (latest.resolved_at == null) return "open";
  return latest.resolved_by === "hand" ? "by_hand" : "none";
}

/** Whether the condition's latest open notification is still unread. */
function isUnreadOpen(key: string): boolean {
  const row = db
    .prepare(
      `SELECT read_at FROM app_messages
       WHERE kind = 'notification' AND condition_key = ? AND resolved_at IS NULL ORDER BY id DESC LIMIT 1`
    )
    .get(key) as { read_at: string | null } | undefined;
  return row != null && row.read_at == null;
}

/** Whether the notified difference has ended and its end is news: it lasted past the day it was notified on. */
function endToNotify(r: NoticeRow): boolean {
  return r.standing_diff_minor == null && r.told_diff_minor != null && r.opened_on != null && r.cleared_on != null && r.cleared_on > r.opened_on;
}

function settleAccount(
  family: BankDifferenceFamily,
  accountId: number,
  readings: readonly BankDifferenceReading[],
  body: string
): void {
  const day = readings.reduce((max, r) => (r.day > max ? r.day : max), "");
  const rows = noticeRows(family, accountId);
  const keyOf = (currency: string) => bankDifferenceConditionKey(family, accountId, currency);
  const changedNow = new Set<string>();

  // A difference that ended the day it was notified is forgotten once that day is over.
  for (const r of rows.values()) {
    if (r.standing_diff_minor == null && r.cleared_on != null && r.cleared_on < day && !endToNotify(r)) {
      r.told_diff_minor = null;
      r.opened_on = null;
    }
  }

  for (const reading of readings) {
    let r = rows.get(reading.currency);
    if (reading.status === "ok") {
      resolveAppMessages(keyOf(reading.currency));
      if (r?.standing_diff_minor != null) {
        r.standing_diff_minor = null;
        r.cleared_on = reading.day;
      }
      continue;
    }
    if (!reading.fresh) continue;
    if (!r) {
      r = { currency: reading.currency, standing_diff_minor: null, told_diff_minor: null, opened_on: null, told_on: null, cleared_on: null };
      rows.set(reading.currency, r);
    }
    const diff = roundToMinorIn(reading.diff, reading.currency);
    if (r.standing_diff_minor !== diff) changedNow.add(r.currency);
    r.standing_diff_minor = diff;
    r.cleared_on = null;
  }

  // Resolved by hand («I know») and unchanged since: nothing to raise or notify.
  const known = new Set<string>();
  for (const r of rows.values()) {
    if (r.standing_diff_minor == null || changedNow.has(r.currency)) continue;
    if (conditionState(keyOf(r.currency)) !== "by_hand") continue;
    known.add(r.currency);
    r.told_diff_minor = r.standing_diff_minor;
  }

  // A currency this run could not judge waits: nothing is notified or restated for it.
  const judged = new Set(readings.map((r) => r.currency));
  const spoken = [...rows.values()].some((r) => r.told_on != null && r.told_on >= day);
  const changed = [...rows.values()].filter((r) => judged.has(r.currency)).filter((r) =>
    r.standing_diff_minor != null ? r.standing_diff_minor !== r.told_diff_minor : endToNotify(r)
  );
  let carrier: string | null = null;
  if (!spoken && changed.length > 0) {
    const differing = changed.find((r) => r.standing_diff_minor != null);
    if (differing) {
      carrier = differing.currency;
      insertAppMessage("notification", DIFFERS_TITLE, body, { conditionKey: keyOf(carrier) });
    } else {
      insertAppMessage("notification", ENDED_TITLE, body);
    }
    for (const r of changed) {
      r.opened_on = r.standing_diff_minor == null ? null : (r.opened_on ?? day);
      r.told_diff_minor = r.standing_diff_minor;
      r.told_on = day;
    }
  }

  const restate = readings.some((r) => r.fresh);
  let unreadStatesIt = false;
  for (const r of rows.values()) {
    if (r.standing_diff_minor == null || known.has(r.currency) || !judged.has(r.currency)) continue;
    const key = keyOf(r.currency);
    // An open condition's text follows the facts without a new notification.
    if (r.currency !== carrier && (restate || conditionState(key) !== "open")) {
      raiseConditionOnce(key, DIFFERS_TITLE, body, { read: true });
    }
    if (restate && isUnreadOpen(key)) unreadStatesIt = true;
  }

  // Today's notification, still unread, now states every standing difference: they are notified.
  const spokeToday = [...rows.values()].some((r) => r.told_on === day);
  for (const r of rows.values()) {
    if (unreadStatesIt && spokeToday && r.standing_diff_minor != null && judged.has(r.currency)) {
      r.opened_on ??= day;
      r.told_diff_minor = r.standing_diff_minor;
      r.told_on = day;
    }
    saveNoticeRow(family, accountId, r);
  }
}

/**
 * Settles a check's verdicts: resolves what agrees, keeps each open condition stating what stands and
 * notifies what is due. `body` states one account as it stands.
 */
export function settleBankDifferences(
  family: BankDifferenceFamily,
  readings: readonly BankDifferenceReading[],
  body: (accountId: number) => string
): void {
  db.transaction(() => {
    for (const accountId of new Set(readings.map((r) => r.account_id))) {
      settleAccount(family, accountId, readings.filter((r) => r.account_id === accountId), body(accountId));
    }
  })();
}
