/**
 * When the two bank checks (a card's cupo, a deposit account's balance) notify. The condition,
 * `bank-cupo:` / `bank-balance:` per account and currency, always states where things stand; what is
 * held back is the unread notification:
 *
 * - none until the difference has lasted: the account still differs, whatever the figure, at a
 *   reading {@link NOTIFY_AFTER_HOURS} after the first that did. Until then the condition is written
 *   already read, and one that ends by itself is only resolved;
 * - then at most one per account per Chile day and family, stating the account as it stands. While
 *   that day's notification is unread, a later change that day is written into it; once read, the
 *   change is notified by the first check of a later day;
 * - none while the difference is the one last notified;
 * - once when a notified difference ends.
 *
 * Days and hours are the bank's observations', never the clock's. A condition resolved by hand stays
 * so while its difference is the same. `bank_difference_notices` holds what stands and what was
 * notified.
 */
import { insertAppMessage, raiseConditionOnce, resolveAppMessages } from "./appMessages.js";
import { chileWallClockAt } from "./chileDate.js";
import { db } from "./db.js";
import { roundToMinorIn } from "./displayUnits.js";

/**
 * How long an account differs before it is notified. Chosen on the differences of December 2026:
 * those that ended by themselves (a movement the bank listed late) did so within 6 hours, and the
 * one that stood lasted two days.
 */
const NOTIFY_AFTER_HOURS = 8;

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
  /** When the bank stated the figure (ISO instant). */
  observed_at: string;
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
  differs_since: string | null;
  last_seen_at: string | null;
  told_on: string | null;
};

function noticeRows(family: BankDifferenceFamily, accountId: number): Map<string, NoticeRow> {
  const rows = db
    .prepare(
      `SELECT currency, standing_diff_minor, told_diff_minor, differs_since, last_seen_at, told_on
       FROM bank_difference_notices WHERE family = ? AND account_id = ? ORDER BY currency`
    )
    .all(family, accountId) as NoticeRow[];
  return new Map(rows.map((r) => [r.currency, r]));
}

function saveNoticeRow(family: BankDifferenceFamily, accountId: number, r: NoticeRow): void {
  db.prepare(
    `INSERT INTO bank_difference_notices
       (family, account_id, currency, standing_diff_minor, told_diff_minor, differs_since, last_seen_at, told_on)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (family, account_id, currency) DO UPDATE SET
       standing_diff_minor = excluded.standing_diff_minor, told_diff_minor = excluded.told_diff_minor,
       differs_since = excluded.differs_since, last_seen_at = excluded.last_seen_at, told_on = excluded.told_on`
  ).run(family, accountId, r.currency, r.standing_diff_minor, r.told_diff_minor, r.differs_since, r.last_seen_at, r.told_on);
}

type LatestCondition = { id: number; read_at: string | null; resolved_at: string | null; resolved_by: string | null };

function latestCondition(key: string): LatestCondition | undefined {
  return db
    .prepare(
      `SELECT id, read_at, resolved_at, resolved_by FROM app_messages
       WHERE kind = 'notification' AND condition_key = ? ORDER BY id DESC LIMIT 1`
    )
    .get(key) as LatestCondition | undefined;
}

const isOpen = (c: LatestCondition | undefined) => c != null && c.resolved_at == null;
const isClosedByHand = (c: LatestCondition | undefined) => c != null && c.resolved_at != null && c.resolved_by === "hand";

/** Since when the account has differed, over its standing currencies; null when none stands. */
function differingSince(rows: Iterable<NoticeRow>): string | null {
  let since: string | null = null;
  for (const r of rows) if (r.differs_since != null && (since == null || r.differs_since < since)) since = r.differs_since;
  return since;
}

/** Whether a reading {@link NOTIFY_AFTER_HOURS} after the first differing one still differed. */
function hasLasted(rows: readonly NoticeRow[]): boolean {
  const since = differingSince(rows);
  if (since == null) return false;
  const from = Date.parse(since);
  return rows.some((r) => r.last_seen_at != null && Date.parse(r.last_seen_at) - from >= NOTIFY_AFTER_HOURS * 3_600_000);
}

/**
 * The notification of a difference: the condition's own row turns unread the first time, so the
 * condition does not count as raised twice; a later one raises it again.
 */
function notifyDifference(key: string, neverTold: boolean, body: string): void {
  const open = latestCondition(key);
  if (neverTold && open != null && open.resolved_at == null) {
    db.prepare(`UPDATE app_messages SET read_at = NULL, title = ?, body = ? WHERE id = ?`).run(DIFFERS_TITLE, body, open.id);
    return;
  }
  insertAppMessage("notification", DIFFERS_TITLE, body, { conditionKey: key });
}

function settleAccount(
  family: BankDifferenceFamily,
  accountId: number,
  readings: readonly BankDifferenceReading[],
  body: string
): void {
  const observed = readings.reduce((max, r) => (r.observed_at > max ? r.observed_at : max), "");
  const day = chileWallClockAt(new Date(observed)).ymd;
  const rows = noticeRows(family, accountId);
  const keyOf = (currency: string) => bankDifferenceConditionKey(family, accountId, currency);
  const sinceBefore = differingSince(rows.values());
  const changedNow = new Set<string>();

  for (const reading of readings) {
    let r = rows.get(reading.currency);
    if (reading.status === "ok") {
      // «I know», then it agreed: its end is no news.
      if (r && isClosedByHand(latestCondition(keyOf(reading.currency)))) r.told_diff_minor = null;
      resolveAppMessages(keyOf(reading.currency));
      if (r) r.standing_diff_minor = r.differs_since = r.last_seen_at = null;
      continue;
    }
    if (!reading.fresh) continue;
    if (!r) {
      r = { currency: reading.currency, standing_diff_minor: null, told_diff_minor: null, differs_since: null, last_seen_at: null, told_on: null };
      rows.set(reading.currency, r);
    }
    const diff = roundToMinorIn(reading.diff, reading.currency);
    if (r.standing_diff_minor !== diff) changedNow.add(r.currency);
    r.standing_diff_minor = diff;
    // A currency that starts to differ while the account already did continues it.
    r.differs_since ??= sinceBefore ?? reading.observed_at;
    if (r.last_seen_at == null || reading.observed_at > r.last_seen_at) r.last_seen_at = reading.observed_at;
  }

  // Resolved by hand («I know») and unchanged since: nothing to raise or notify.
  const known = new Set<string>();
  for (const r of rows.values()) {
    if (r.standing_diff_minor != null && !changedNow.has(r.currency) && isClosedByHand(latestCondition(keyOf(r.currency)))) known.add(r.currency);
  }

  // A currency this run could not judge waits: nothing is notified or restated for it.
  const judged = new Set(readings.map((r) => r.currency));
  const standing = [...rows.values()].filter((r) => r.standing_diff_minor != null);
  const lasted = hasLasted(standing);
  const spoken = [...rows.values()].some((r) => r.told_on != null && r.told_on >= day);
  const changed = [...rows.values()].filter(
    (r) =>
      judged.has(r.currency) &&
      !known.has(r.currency) &&
      r.standing_diff_minor !== r.told_diff_minor &&
      (r.standing_diff_minor == null || lasted)
  );
  let carrier: string | null = null;
  if (!spoken && changed.length > 0) {
    const differing = changed.find((r) => r.standing_diff_minor != null);
    if (differing) {
      carrier = differing.currency;
      notifyDifference(keyOf(carrier), differing.told_diff_minor == null, body);
    } else {
      insertAppMessage("notification", ENDED_TITLE, body);
    }
    for (const r of changed) {
      r.told_diff_minor = r.standing_diff_minor;
      r.told_on = day;
    }
  }

  const restate = readings.some((r) => r.fresh);
  let unreadStatesIt = false;
  for (const r of standing) {
    if (known.has(r.currency) || !judged.has(r.currency)) continue;
    const key = keyOf(r.currency);
    // An open condition's text follows the facts without a new notification.
    if (r.currency !== carrier && (restate || !isOpen(latestCondition(key)))) {
      raiseConditionOnce(key, DIFFERS_TITLE, body, { read: true });
    }
    const latest = latestCondition(key);
    if (restate && latest != null && latest.resolved_at == null && latest.read_at == null) unreadStatesIt = true;
  }

  // Today's notification, still unread, now states every standing difference: they are notified.
  if (unreadStatesIt && [...rows.values()].some((r) => r.told_on === day)) {
    for (const r of standing) {
      if (!judged.has(r.currency)) continue;
      r.told_diff_minor = r.standing_diff_minor;
      r.told_on = day;
    }
  }
  for (const r of rows.values()) saveNoticeRow(family, accountId, r);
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
  // Lider's readings carry Chile's offset and the others UTC: instants are stored and compared in UTC.
  const inUtc = readings.map((r) => ({ ...r, observed_at: new Date(r.observed_at).toISOString() }));
  db.transaction(() => {
    for (const accountId of new Set(inUtc.map((r) => r.account_id))) {
      settleAccount(family, accountId, inUtc.filter((r) => r.account_id === accountId), body(accountId));
    }
  })();
}
