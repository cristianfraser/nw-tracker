/**
 * Money asked for that has not landed yet (`pending_arrivals`, migration 403; plan
 * docs/calendar-plan.md §2.3): «$X from <goal>, expected on the Nth».
 *
 * A pending arrival is a record of a PROMISE, never a movement: nothing here writes to `movements`,
 * so it is in no balance, flow, valuation or P/L. Until the money lands the goal still holds its
 * cuotas and the bank account does not have the pesos; the calendar and the home tile only list it.
 *
 * - **Written at import, from structured fields.** A Fintual peso retiro request
 *   (`broker.notifications` `withdrawal_requested` in the home currency) and a stored dollar
 *   withdrawal request (`broker_withdrawal_requests`) each write one row, keyed by their mail
 *   (`UNIQUE (source, source_ref)`), so the whole staged set resent every run writes nothing twice
 *   and a resolved arrival never reopens. Accounts are resolved once, at write: the goal by the
 *   Fintual goal lookup, the destination by the account number the mail prints
 *   (`retiroDestinationAccount`) or Fintual's peso balance; one the app cannot resolve writes
 *   nothing and is reported for a person (`requires_manual`).
 * - **Landed by the movement that pays it, never by text.** A peso retiro lands on a
 *   `withdrawal_paid` transfer the same apply wrote, promoted or matched: same goal, destination
 *   and currency, the same pesos (within ±2 % only when the mail said the amount may vary), paid on
 *   or after the request day; one to one, oldest request first. A dollar request lands on its wire
 *   booking (`incoming_wire_bookings`).
 * - **Cancelled by the broker's mail** (goal + amount + request minute: exactly one arrival, else
 *   reported and nothing changed) **or by hand** (`POST /api/pending-arrivals/:id/cancel`). Nothing
 *   cancels a live arrival by time.
 * - **First import.** A request written for the first time whose expected day is more than
 *   {@link EXPIRED_AFTER_DAYS} days back and that nothing landed is stored `expired` (listed in the
 *   report, no notification): the historical requests of a resent mail set.
 * - **Late.** Past its expected day with nothing landed an arrival reads `late`; two Chile bank
 *   days past it one notification is raised (condition key `pending-arrival:<id>`), resolved when
 *   the arrival lands or is cancelled.
 */
import { minorAmountSql } from "./moneySql.js";
import type { BrokerNotification, PendingArrivalsApplyReport } from "nw-tracker-contracts";
import type { Money, PendingArrivalDto, PendingArrivalSource } from "nw-tracker-contracts/dto";
import { addDaysIso } from "nw-tracker-contracts";
import { accountOrNull, fintualClpBalanceAccountId } from "./brokerAdapter.js";
import { brokerNotificationIsBookable, isHomeCurrencyWithdrawalRequest } from "./brokerNotifications.js";
import { chileWallClockAt } from "./chileDate.js";
import { db } from "./db.js";
import { toMinorIn } from "./displayUnits.js";
import { fintualGoalAccountId, retiroDestinationAccount } from "./fintualWithdrawalPairing.js";
import { InputError } from "./inputError.js";
import { insertAppMessage, resolveAppMessages } from "./appMessages.js";
import { nextChileBusinessDayYmd } from "./marketHolidays.js";

/** A first-imported request this many days past its expected day, with nothing that landed it, is history. */
export const EXPIRED_AFTER_DAYS = 10;
/** How far a paid retiro may differ from a request whose mail says the amount may vary. */
const VARYING_AMOUNT_TOLERANCE = 0.02;
/** Chile bank days past the expected day before a late arrival raises its notification. */
const LATE_NOTIFY_BANK_DAYS = 2;

export const PENDING_ARRIVAL_LATE_TITLE = "Expected money not received";

export function pendingArrivalConditionKey(id: number): string {
  return `pending-arrival:${id}`;
}

type PendingArrivalState = "pending" | "landed" | "cancelled" | "expired";

type ArrivalRow = {
  id: number;
  source: PendingArrivalSource;
  source_ref: string;
  requested_at: string;
  from_account_id: number | null;
  from_label: string;
  to_account_id: number | null;
  amount: number;
  currency: string;
  amount_final: number;
  expected_on: string;
  expected_on_stated: number;
  cancel_until: string | null;
  state: PendingArrivalState;
  landed_movement_id: number | null;
  cancel_message_id: string | null;
};

type NewArrival = {
  source: PendingArrivalSource;
  source_ref: string;
  requested_at: string;
  from_account_id: number | null;
  from_label: string;
  to_account_id: number;
  amount: number;
  currency: string;
  amount_final: boolean;
  expected_on: string;
  expected_on_stated: boolean;
  cancel_until: string | null;
};

export function emptyPendingArrivalsReport(): PendingArrivalsApplyReport {
  return { written: [], landed: [], cancelled: [], expired: [], requires_manual: [], unmatched_cancellations: [], late_notified: [] };
}

/** An instant as stored: ISO UTC, so a minute compares as a string prefix. */
function isoUtc(instant: string): string {
  const t = new Date(instant);
  if (Number.isNaN(t.getTime())) throw new Error(`pending arrival: "${instant}" is not an instant`);
  return t.toISOString();
}

const selectBySource = () => db.prepare(`SELECT *, ${minorAmountSql("amount_minor", "currency")} AS amount FROM pending_arrivals WHERE source = ? AND source_ref = ?`);

function insertArrival(a: NewArrival): number {
  const r = db
    .prepare(
      `INSERT INTO pending_arrivals (source, source_ref, requested_at, from_account_id, from_label, to_account_id, amount_minor,
         currency, amount_final, expected_on, expected_on_stated, cancel_until, state)
       VALUES (@source, @source_ref, @requested_at, @from_account_id, @from_label, @to_account_id, @amount,
         @currency, @amount_final, @expected_on, @expected_on_stated, @cancel_until, 'pending')`
    )
    .run({ ...a, amount: toMinorIn(a.amount, a.currency), amount_final: a.amount_final ? 1 : 0, expected_on_stated: a.expected_on_stated ? 1 : 0 });
  return Number(r.lastInsertRowid);
}

function landArrival(id: number, movementId: number | null, by: "movement" | "wire_booking", report: PendingArrivalsApplyReport): void {
  db.prepare(
    `UPDATE pending_arrivals SET state = 'landed', landed_movement_id = ?, resolved_by = ?, resolved_at = datetime('now')
     WHERE id = ? AND state = 'pending'`
  ).run(movementId, by, id);
  report.landed.push({ id, movement_id: movementId });
  resolveAppMessages(pendingArrivalConditionKey(id));
}

/**
 * Fintual's peso retiro requests → arrivals (new ones only). Returns the ids written now, which a
 * first import may expire.
 */
function writeFintualRetiroRequests(notifications: readonly BrokerNotification[], report: PendingArrivalsApplyReport): Set<number> {
  const written = new Set<number>();
  const existing = selectBySource();
  for (const n of notifications) {
    if (!isHomeCurrencyWithdrawalRequest(n) || !brokerNotificationIsBookable(n)) continue;
    if (existing.get("fintual_mail", n.message_id) != null) continue;
    const manual = (reason: string) => report.requires_manual.push({ message_id: n.message_id, subject: n.subject, reason });
    const goal = n.goal_name!;
    const from = fintualGoalAccountId(goal);
    if (from == null) {
      manual(`no Fintual goal account named "${goal}"`);
      continue;
    }
    let to: number;
    if (n.paid_to === "broker_balance") {
      const balance = accountOrNull(() => fintualClpBalanceAccountId());
      if (balance == null) {
        manual("no Fintual peso balance account to receive a retiro to the balance");
        continue;
      }
      to = balance;
    } else {
      const destination = retiroDestinationAccount(n.destination_account);
      if ("requires_manual" in destination) {
        manual(destination.requires_manual);
        continue;
      }
      to = destination.account_id;
    }
    const id = insertArrival({
      source: "fintual_mail",
      source_ref: n.message_id,
      requested_at: isoUtc(n.requested_at!),
      from_account_id: from,
      from_label: n.fund_name ? `${goal} · ${n.fund_name}` : goal,
      to_account_id: to,
      amount: n.amount!,
      currency: n.currency!,
      amount_final: n.amount_final!,
      expected_on: n.due_on!,
      expected_on_stated: true,
      cancel_until: n.cancel_until ? isoUtc(n.cancel_until) : null,
    });
    written.add(id);
  }
  return written;
}

function amountsMatch(arrival: Pick<ArrivalRow, "amount" | "amount_final">, paid: number): boolean {
  if (arrival.amount_final === 1) return Math.round(paid) === Math.round(arrival.amount);
  return Math.abs(paid - arrival.amount) <= arrival.amount * VARYING_AMOUNT_TOLERANCE;
}

/**
 * Lands the pending Fintual peso arrivals on the paid retiros' transfers (`movementIds`: what the
 * apply wrote, promoted or matched for each `withdrawal_paid`). One to one, oldest request first,
 * each on the earliest fitting transfer no arrival holds.
 */
function landFintualRetiros(movementIds: readonly number[], report: PendingArrivalsApplyReport): void {
  if (movementIds.length === 0) return;
  const held = new Set(
    (db.prepare(`SELECT landed_movement_id FROM pending_arrivals WHERE landed_movement_id IS NOT NULL`).all() as { landed_movement_id: number }[]).map(
      (r) => r.landed_movement_id
    )
  );
  const movement = db.prepare(`SELECT id, from_account_id, to_account_id, ${minorAmountSql("amount_minor", "currency")} AS amount, currency, occurred_on FROM movements WHERE id = ?`);
  const transfers = [...new Set(movementIds)]
    .filter((id) => !held.has(id))
    .map((id) => movement.get(id) as { id: number; from_account_id: number | null; to_account_id: number | null; amount: number; currency: string; occurred_on: string } | undefined)
    .filter((m): m is NonNullable<typeof m> => m != null && m.from_account_id != null && m.to_account_id != null)
    .sort((a, b) => a.occurred_on.localeCompare(b.occurred_on) || a.id - b.id);
  const arrivals = db
    .prepare(`SELECT *, ${minorAmountSql("amount_minor", "currency")} AS amount FROM pending_arrivals WHERE source = 'fintual_mail' AND state = 'pending' ORDER BY requested_at, id`)
    .all() as ArrivalRow[];
  const claimed = new Set<number>();
  for (const a of arrivals) {
    const requestDay = chileWallClockAt(new Date(a.requested_at)).ymd;
    const hit = transfers.find(
      (m) =>
        !claimed.has(m.id) &&
        m.from_account_id === a.from_account_id &&
        m.to_account_id === a.to_account_id &&
        m.currency === a.currency &&
        m.occurred_on >= requestDay &&
        amountsMatch(a, m.amount)
    );
    if (!hit) continue;
    claimed.add(hit.id);
    landArrival(a.id, hit.id, "movement", report);
  }
}

/**
 * Fintual's «Solicitud de retiro cancelada»: the one arrival of that goal, amount and request
 * minute is cancelled. None, several or one already landed: reported, nothing changed. A resent
 * cancellation finds the arrival it already cancelled and changes nothing.
 */
function cancelFromMails(notifications: readonly BrokerNotification[], report: PendingArrivalsApplyReport): void {
  const candidates = db.prepare(
    `SELECT *, ${minorAmountSql("amount_minor", "currency")} AS amount FROM pending_arrivals
     WHERE source = 'fintual_mail' AND from_account_id = ? AND currency = ? AND substr(requested_at, 1, 16) = ?`
  );
  for (const n of notifications) {
    if (n.kind !== "withdrawal_cancelled" || !brokerNotificationIsBookable(n)) continue;
    const unmatched = (reason: string) => report.unmatched_cancellations.push({ message_id: n.message_id, subject: n.subject, reason });
    const goal = fintualGoalAccountId(n.goal_name!);
    if (goal == null) {
      unmatched(`no Fintual goal account named "${n.goal_name}"`);
      continue;
    }
    const minute = isoUtc(n.requested_at!).slice(0, 16);
    const rows = (candidates.all(goal, n.currency, minute) as ArrivalRow[]).filter((r) => Math.round(r.amount) === Math.round(n.amount!));
    if (rows.some((r) => r.cancel_message_id === n.message_id)) continue;
    const open = rows.filter((r) => (r.state === "pending" || r.state === "expired") && r.cancel_message_id == null);
    if (open.length > 1) {
      unmatched(`${open.length} requests of ${n.amount} at ${n.requested_at} are on file`);
      continue;
    }
    if (open.length === 0) {
      unmatched(rows.length > 0 ? `its request is already ${rows[0]!.state}` : `no request of ${n.amount} at ${n.requested_at} is on file`);
      continue;
    }
    const a = open[0]!;
    db.prepare(
      `UPDATE pending_arrivals SET state = 'cancelled', resolved_by = 'cancel_mail', cancel_message_id = ?, resolved_at = datetime('now')
       WHERE id = ?`
    ).run(n.message_id, a.id);
    report.cancelled.push({ id: a.id, message_id: n.message_id });
    resolveAppMessages(pendingArrivalConditionKey(a.id));
  }
}

/** First import: the arrivals written now whose expected day is long past and that nothing landed. */
function expireFirstImport(writtenNow: ReadonlySet<number>, today: string, report: PendingArrivalsApplyReport): void {
  if (writtenNow.size === 0) return;
  const cutoff = addDaysIso(today, -EXPIRED_AFTER_DAYS);
  const row = db.prepare(`SELECT *, ${minorAmountSql("amount_minor", "currency")} AS amount FROM pending_arrivals WHERE id = ?`);
  for (const id of writtenNow) {
    const a = row.get(id) as ArrivalRow;
    if (a.state !== "pending" || a.expected_on >= cutoff) continue;
    db.prepare(`UPDATE pending_arrivals SET state = 'expired', resolved_by = 'first_import', resolved_at = datetime('now') WHERE id = ?`).run(id);
    report.expired.push({ id, source_ref: a.source_ref, expected_on: a.expected_on });
  }
}

/** The day a late arrival raises its notification: {@link LATE_NOTIFY_BANK_DAYS} Chile bank days past its expected day. */
export function lateNotificationDay(expectedOn: string): string {
  let day = expectedOn;
  for (let i = 0; i < LATE_NOTIFY_BANK_DAYS; i++) {
    const next = nextChileBusinessDayYmd(day);
    if (next == null) throw new Error(`pending arrival: no Chile bank day after ${day}`);
    day = next;
  }
  return day;
}

/** One notification per arrival still pending two Chile bank days past its expected day. */
export function notifyLatePendingArrivals(today: string, report: PendingArrivalsApplyReport = emptyPendingArrivalsReport()): PendingArrivalsApplyReport {
  const rows = db
    .prepare(
      `SELECT p.*, ${minorAmountSql("p.amount_minor", "p.currency")} AS amount, a.name AS to_account_name FROM pending_arrivals p LEFT JOIN accounts a ON a.id = p.to_account_id
       WHERE p.state = 'pending' AND p.late_notified_at IS NULL AND p.expected_on < ? ORDER BY p.expected_on, p.id`
    )
    .all(today) as (ArrivalRow & { to_account_name: string | null })[];
  for (const a of rows) {
    if (lateNotificationDay(a.expected_on) > today) continue;
    insertAppMessage(
      "notification",
      PENDING_ARRIVAL_LATE_TITLE,
      `${a.from_label}: ${a.amount} ${a.currency.toUpperCase()} expected on ${a.expected_on}` +
        `${a.to_account_name ? ` into ${a.to_account_name}` : ""} has not landed (requested ${a.requested_at.slice(0, 16)}Z). ` +
        "It resolves when the money lands; cancel it by hand if it will not arrive.",
      { conditionKey: pendingArrivalConditionKey(a.id) }
    );
    db.prepare(`UPDATE pending_arrivals SET late_notified_at = datetime('now') WHERE id = ?`).run(a.id);
    report.late_notified.push({ id: a.id, expected_on: a.expected_on });
  }
  return report;
}

/**
 * Everything one `broker.notifications` apply of Fintual's mails does to the arrivals: write the
 * new peso requests, land them on the paid retiros' transfers (`paidMovementIds`), apply the
 * cancellation mails, expire what a first import found long past, notify what is late. Runs inside
 * the apply's transaction (a dry run rolls it back). Writes nothing to `movements`.
 */
export function applyFintualPendingArrivals(
  notifications: readonly BrokerNotification[],
  paidMovementIds: readonly number[],
  today: string,
  report: PendingArrivalsApplyReport = emptyPendingArrivalsReport()
): PendingArrivalsApplyReport {
  const writtenNow = writeFintualRetiroRequests(notifications, report);
  landFintualRetiros(paidMovementIds, report);
  cancelFromMails(notifications, report);
  expireFirstImport(writtenNow, today, report);
  recordWritten(writtenNow, report);
  return report;
}

function recordWritten(ids: ReadonlySet<number>, report: PendingArrivalsApplyReport): void {
  const row = db.prepare(`SELECT *, ${minorAmountSql("amount_minor", "currency")} AS amount FROM pending_arrivals WHERE id = ?`);
  for (const id of ids) {
    const a = row.get(id) as ArrivalRow;
    report.written.push({ id, source_ref: a.source_ref, expected_on: a.expected_on, amount: a.amount, currency: a.currency, state: a.state });
  }
}

/** A stored dollar withdrawal request as an arrival's source (`incomingWires.ts` resolves its accounts). */
export type WithdrawalRequestArrival = {
  message_id: string;
  requested_at: string;
  subject: string;
  currency: string;
  net_amount: number;
  due_on: string;
  /** The broker's cash account the wire leaves; null when the app has none. */
  from_account_id: number | null;
  from_label: string;
  /** The account the destination number names; null when none is declared (the wire step reports it). */
  to_account_id: number | null;
  /** The booking that paid it, when booked: its transfer (null once deleted). */
  booking: { transfer_movement_id: number | null } | null;
};

/**
 * The stored dollar withdrawal requests' arrivals: a request without one writes it (net amount,
 * `expected_on` = its pay day; a request whose destination no account declares is the wire step's
 * report and writes nothing), a booked request lands its arrival on the booking's transfer, and a
 * first-written request long past its pay day with no booking is expired.
 */
export function recordWithdrawalRequestArrivals(
  requests: readonly WithdrawalRequestArrival[],
  today: string,
  report: PendingArrivalsApplyReport = emptyPendingArrivalsReport()
): PendingArrivalsApplyReport {
  const existing = selectBySource();
  const writtenNow = new Set<number>();
  for (const r of requests) {
    let row = existing.get("fintual_mail", r.message_id) as ArrivalRow | undefined;
    if (row == null) {
      if (r.to_account_id == null) continue;
      const id = insertArrival({
        source: "fintual_mail",
        source_ref: r.message_id,
        requested_at: isoUtc(r.requested_at),
        from_account_id: r.from_account_id,
        from_label: r.from_label,
        to_account_id: r.to_account_id,
        amount: r.net_amount,
        currency: r.currency,
        amount_final: true,
        expected_on: r.due_on,
        expected_on_stated: true,
        cancel_until: null,
      });
      writtenNow.add(id);
      row = existing.get("fintual_mail", r.message_id) as ArrivalRow;
    }
    if (row.state === "pending" && r.booking != null) landArrival(row.id, r.booking.transfer_movement_id, "wire_booking", report);
  }
  expireFirstImport(writtenNow, today, report);
  recordWritten(writtenNow, report);
  return report;
}

/**
 * Every arrival still pending, the one reader for every surface (calendar, home tile, account
 * pages): oldest expected day first. `late` once its expected day is before `today`.
 */
export function listPendingArrivals(today: string): PendingArrivalDto[] {
  const rows = db
    .prepare(`SELECT *, ${minorAmountSql("amount_minor", "currency")} AS amount FROM pending_arrivals WHERE state = 'pending' ORDER BY expected_on, requested_at, id`)
    .all() as ArrivalRow[];
  return rows.map((a) => ({
    id: a.id,
    source: a.source,
    source_ref: a.source_ref,
    requested_at: a.requested_at,
    from_account_id: a.from_account_id,
    from_label: a.from_label,
    to_account_id: a.to_account_id,
    amount: { value: a.amount, currency: a.currency },
    amount_final: a.amount_final === 1,
    expected_on: a.expected_on,
    expected_on_stated: a.expected_on_stated === 1,
    cancel_until: a.cancel_until,
    status: a.expected_on < today ? "late" : "pending",
  }));
}

/**
 * Closes a pending arrival by hand (money that will not come: a source with no cancellation mail).
 * An unknown id is a 404, one no longer pending a 409. Resolves its late notification.
 */
export function cancelPendingArrivalByHand(id: number, note: string | null): { id: number; state: "cancelled" } {
  const row = db.prepare(`SELECT state FROM pending_arrivals WHERE id = ?`).get(id) as { state: PendingArrivalState } | undefined;
  if (!row) throw new InputError(`pending arrival ${id} not found`, 404);
  if (row.state !== "pending") throw new InputError(`pending arrival ${id} is already ${row.state}`, 409);
  db.prepare(
    `UPDATE pending_arrivals SET state = 'cancelled', resolved_by = 'hand', resolution_note = ?, resolved_at = datetime('now') WHERE id = ?`
  ).run(note && note.length > 0 ? note : null, id);
  resolveAppMessages(pendingArrivalConditionKey(id));
  return { id, state: "cancelled" };
}

/** An arrival that landed, as the calendar's past days read it: the request and the movement that landed it. */
export type LandedArrival = Omit<PendingArrivalDto, "status"> & {
  /** The landing movement's day. */
  landed_on: string;
  /** What landed, in its own currency: the movement's to-leg (a conversion's counter leg), never what was asked. */
  landed_amount: Money;
};

/**
 * Arrivals landed from `from` through `to` (ISO days, inclusive) by the day of the movement that
 * landed them (docs/calendar-plan.md §2.8), and how many landed rows of those days have no movement
 * on file (landed without one, or its movement re-imported away: `ON DELETE SET NULL`), counted by
 * the Chile day they were marked landed (`resolved_at`) — not listed, since no movement states it.
 */
export function listLandedArrivals(from: string, to: string): { arrivals: LandedArrival[]; without_movement: number } {
  const rows = db
    .prepare(
      `SELECT a.*, ${minorAmountSql("a.amount_minor", "a.currency")} AS amount, m.occurred_on AS landed_on, ${minorAmountSql("m.amount_minor", "m.currency")} AS m_amount, m.currency AS m_currency,
              ${minorAmountSql("m.counter_amount_minor", "m.counter_currency")} AS m_counter_amount, m.counter_currency AS m_counter_currency
         FROM pending_arrivals a JOIN movements m ON m.id = a.landed_movement_id
        WHERE a.state = 'landed' AND m.occurred_on BETWEEN ? AND ?
        ORDER BY m.occurred_on, a.id`
    )
    .all(from, to) as (ArrivalRow & {
    landed_on: string;
    m_amount: number;
    m_currency: string;
    m_counter_amount: number | null;
    m_counter_currency: string | null;
  })[];
  const unmoored = db
    .prepare(`SELECT resolved_at FROM pending_arrivals WHERE state = 'landed' AND landed_movement_id IS NULL`)
    .all() as { resolved_at: string }[];
  const n = unmoored.filter((r) => {
    // `datetime('now')`: UTC, «YYYY-MM-DD HH:MM:SS».
    const at = new Date(`${r.resolved_at.replace(" ", "T")}Z`);
    if (Number.isNaN(at.getTime())) throw new Error(`pending arrival: resolved_at «${r.resolved_at}» is not a UTC datetime`);
    const day = chileWallClockAt(at).ymd;
    return day >= from && day <= to;
  }).length;
  return {
    arrivals: rows.map((a) => ({
      id: a.id,
      source: a.source,
      source_ref: a.source_ref,
      requested_at: a.requested_at,
      from_account_id: a.from_account_id,
      from_label: a.from_label,
      to_account_id: a.to_account_id,
      amount: { value: a.amount, currency: a.currency },
      amount_final: a.amount_final === 1,
      expected_on: a.expected_on,
      expected_on_stated: a.expected_on_stated === 1,
      cancel_until: a.cancel_until,
      landed_on: a.landed_on,
      landed_amount:
        a.m_counter_currency != null && a.m_counter_amount != null
          ? { value: Math.abs(a.m_counter_amount), currency: a.m_counter_currency }
          : { value: Math.abs(a.m_amount), currency: a.m_currency },
    })),
    without_movement: n,
  };
}
