/**
 * Withdrawals a broker wires to one of the client's own accounts, booked from mail alone, in the
 * currency the request states: from the broker's cash account in that currency (`broker_cash`
 * `<broker>|<currency>`) to the destination account declared in it (`bank_account_numbers`).
 *
 * The receiving account's own statement (`foreignAccountStatements.ts`) may take months, so mails
 * come first. Three of them describe one withdrawal:
 *
 * - The broker's confirmation (Fintual «Retiro en dólares confirmado», `broker.notifications`
 *   kind `withdrawal_requested`): gross, fee, net, destination account and the day it will pay.
 *   It can still be cancelled, so it books nothing on its own; it is stored as a request.
 * - The sending bank's copy of the transfer message (Banco Security's MT103: value date, amount,
 *   ordering customer, beneficiary account) and the receiving bank's notice (Santander «orden de
 *   pago recibida»: order number and amount), `bank_account.incoming_wires`. Either one proves
 *   the money moved, and so does the line of a statement that names a payment order.
 *
 * A request pairs with the one wire into its destination account for exactly its net amount, from
 * the day it was requested to a week past its pay day. The pair books a transfer broker cash →
 * destination account for the net, on the wire's value date, plus the broker's fee as a `cash_fee`
 * on the broker cash account (gross − net). A credit the account's statement already wrote becomes that
 * transfer in place, never a second one. A notice read after its wire was booked joins that booking
 * ({@link linkLateNotices}), so it is never left for a later request. Every apply re-pairs everything stored; a booking is
 * recorded per request and never repeated, even after its movements are deleted.
 */
import { minorAmountSql } from "./moneySql.js";
import { roundToMinorIn } from "./displayUnits.js";
import { addDaysIso, daysBetweenIso, normalizeAccountNumber } from "nw-tracker-contracts";
import type {
  BankAccountIncomingWiresApplyDetails,
  BankAccountIncomingWiresPayload,
  BrokerNotification,
  IncomingWireBookingReport,
  IncomingWireNotice,
  PendingArrivalsApplyReport,
} from "nw-tracker-contracts";

import { chileCalendarTodayYmd, chileWallClockAt } from "./chileDate.js";
import { db } from "./db.js";
import { pairOneToOne } from "./matching/pairing.js";
import { bankPostedOn, redateMovementKeepingBankDay } from "./movementBankPostings.js";
import { insertMovement, promoteSingleLegToTransfer, restateMovementDay } from "./movementWrites.js";
import { supersedeForeignStatementRows } from "./foreignAccountRows.js";
import { MATCH_WINDOWS } from "./matching/windows.js";
import { storeOnce } from "./ingestReceiver.js";
import { accountOrNull, brokerCashAccountIdIn } from "./brokerAdapter.js";
import {
  emptyPendingArrivalsReport,
  notifyLatePendingArrivals,
  recordWithdrawalRequestArrivals,
  type WithdrawalRequestArrival,
} from "./pendingArrivals.js";
import { requireLoadedCurrency } from "./ingestCurrencies.js";
import { APP_EVIDENCE } from "./flows/movementEvidence.js";

/** How long after its pay day a request waits for its wire before it is reported overdue. */
const OVERDUE_AFTER_DUE_DAYS = MATCH_WINDOWS.incoming_wire_overdue.daysAfter;
/** How far past its pay day a wire may still pay a request. */
const WIRE_AFTER_DUE_DAYS = MATCH_WINDOWS.incoming_wire_request.daysAfter;
/** Notices of one wire: the receiving bank may mail a day after the value date. */
const NOTICES_OF_ONE_WIRE_DAYS = MATCH_WINDOWS.incoming_wire_notices.daysAfter;
/** A hand-entered transfer counts as the booked one within this window. */
const EXISTING_TRANSFER_WINDOW_DAYS = MATCH_WINDOWS.incoming_wire_existing_transfer.daysAfter;

export type WithdrawalRequest = {
  message_id: string;
  broker: "fintual";
  requested_at: string;
  subject: string;
  currency: string;
  gross_amount: number;
  net_amount: number;
  destination_account: string;
  due_on: string;
};

const cents = (usd: number): number => roundToMinorIn(usd, "usd"); // convention-ok: the broker's dollar wallet and wires are dollars by source

/** The broker notification as a request, or a throw when it lacks what a request needs. */
export function withdrawalRequestFromNotification(n: BrokerNotification, broker: "fintual"): WithdrawalRequest {
  if (n.kind !== "withdrawal_requested") throw new Error(`notification ${n.message_id} is not a withdrawal request`);
  if (n.currency == null) throw new Error(`withdrawal request ${n.message_id}: the notification states no currency`);
  const currency = requireLoadedCurrency(n.currency, "broker.notifications withdrawal request");
  if (n.amount == null || n.gross_amount == null || !n.destination_account || !n.due_on) {
    throw new Error(`withdrawal request ${n.message_id} does not state net, gross, destination account and pay day`);
  }
  if (cents(n.amount) > cents(n.gross_amount)) {
    throw new Error(`withdrawal request ${n.message_id}: net ${n.amount} above gross ${n.gross_amount}`);
  }
  return {
    message_id: n.message_id,
    broker,
    requested_at: n.occurred_at,
    subject: n.subject,
    currency,
    gross_amount: n.gross_amount,
    net_amount: n.amount,
    destination_account: n.destination_account,
    due_on: n.due_on,
  };
}

const REQUEST_COLUMNS = [
  "message_id",
  "broker",
  "requested_at",
  "subject",
  "currency",
  "gross_amount",
  "net_amount",
  "destination_account",
  "due_on",
] as const;

const NOTICE_COLUMNS = [
  "message_id",
  "bank",
  "reported_by",
  "sent_at_chile",
  "subject",
  "value_date",
  "currency",
  "amount",
  "beneficiary_bank",
  "beneficiary_account",
  "beneficiary_name",
  "ordering_name",
  "ordering_account",
  "ordering_bank",
  "reference",
  "remittance",
] as const;

function noticeRow(n: IncomingWireNotice): Record<(typeof NOTICE_COLUMNS)[number], string | number | null> {
  return {
    message_id: n.message_id,
    bank: n.bank,
    reported_by: n.reported_by,
    sent_at_chile: n.sent_at_chile,
    subject: n.subject,
    value_date: n.value_date,
    currency: n.currency,
    amount: n.amount,
    beneficiary_bank: n.beneficiary.bank,
    beneficiary_account: n.beneficiary.account,
    beneficiary_name: n.beneficiary.name,
    ordering_name: n.ordering.name,
    ordering_account: n.ordering.account,
    ordering_bank: n.ordering.bank,
    reference: n.reference,
    remittance: n.remittance,
  };
}

function rowNotice(r: Record<string, unknown>): IncomingWireNotice {
  const s = (v: unknown) => (v == null ? null : String(v));
  return {
    message_id: String(r.message_id),
    bank: String(r.bank),
    reported_by: r.reported_by as IncomingWireNotice["reported_by"],
    sent_at_chile: String(r.sent_at_chile),
    subject: String(r.subject),
    value_date: String(r.value_date),
    currency: String(r.currency),
    amount: Number(r.amount),
    beneficiary: { bank: s(r.beneficiary_bank), account: s(r.beneficiary_account), name: s(r.beneficiary_name) },
    ordering: { name: s(r.ordering_name), account: s(r.ordering_account), bank: s(r.ordering_bank) },
    reference: s(r.reference),
    remittance: s(r.remittance),
  };
}

/** Stores what is new; a resent mail must state the same (`IngestConflict`). Returns how many were new. */
function storeRows(
  table: string,
  columns: readonly string[],
  rows: readonly Record<string, unknown>[]
): number {
  const existing = db.prepare(`SELECT * FROM ${table} WHERE message_id = ?`);
  const insert = db.prepare(`INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map((c) => `@${c}`).join(", ")})`);
  return storeOnce(rows, {
    table,
    key: (row) => String(row.message_id),
    load: (row) => existing.get(row.message_id) as Record<string, unknown> | undefined,
    row: (row) => Object.fromEntries(columns.map((c) => [c, row[c] ?? null])),
    insert: (row) => void insert.run(row),
  }).added;
}

export function storeWithdrawalRequests(requests: readonly WithdrawalRequest[]): number {
  return storeRows("broker_withdrawal_requests", REQUEST_COLUMNS, requests);
}

export function storeIncomingWireNotices(notices: readonly IncomingWireNotice[]): number {
  return storeRows("incoming_wire_notices", NOTICE_COLUMNS, notices.map(noticeRow));
}

/** The client's account a number names in a currency (`bank_account_numbers`), or null. */
function accountForNumber(number: string, currency: string, issuer: string | null): number | null {
  const rows = db
    .prepare(`SELECT account_id, issuer, number FROM bank_account_numbers WHERE currency = ?`)
    .all(currency) as { account_id: number; issuer: string; number: string }[];
  const hits = rows.filter((r) => normalizeAccountNumber(r.number) === normalizeAccountNumber(number) && (issuer == null || r.issuer === issuer));
  if (hits.length > 1) throw new Error(`account number ${number} (${currency}) is declared ${hits.length} times`);
  return hits[0]?.account_id ?? null;
}

/**
 * The account a notice's wire landed in: the beneficiary account it prints, or, for a receiving
 * bank's notice that prints none, that bank's one account in the currency.
 */
function noticeAccountId(n: IncomingWireNotice): number | null {
  if (n.beneficiary.account) return accountForNumber(n.beneficiary.account, n.currency, n.beneficiary.bank);
  if (n.reported_by !== "receiving_bank") return null;
  const rows = db
    .prepare(`SELECT account_id FROM bank_account_numbers WHERE issuer = ? AND currency = ?`)
    .all(n.bank, n.currency) as { account_id: number }[];
  return rows.length === 1 ? rows[0]!.account_id : null;
}

type Wire = {
  account_id: number | null;
  currency: string;
  amount_cents: number;
  /** The sending bank's value date when one mailed, else the receiving bank's notice day. */
  value_date: string;
  notices: IncomingWireNotice[];
  /** The account's own statement line for it, still a credit from nowhere. */
  statement_row: StatementCredit | null;
};

type StatementCredit = { movement_id: number; account_id: number; currency: string; amount: number; posted_on: string; reference: string };

/** The credits statements list as payment orders that no transfer explains yet. */
const listStatementCredits = db.prepare(
  `SELECT m.id AS movement_id, m.account_id, r.currency, ${minorAmountSql("r.amount_minor", "r.currency")} AS amount, r.posted_on, r.wire_reference AS reference
   FROM foreign_account_statement_rows r JOIN movements m ON m.id = r.movement_id
   WHERE r.amount_minor > 0 AND r.wire_reference IS NOT NULL AND m.account_id IS NOT NULL ORDER BY r.posted_on, r.wire_reference`
);

/** Ties each statement credit to the wire its notices already describe, or makes it a wire of its own. */
function addStatementCredits(wires: Wire[], credits: readonly StatementCredit[]): void {
  for (const c of credits) {
    const same = wires.filter(
      (w) =>
        w.statement_row == null &&
        w.account_id === c.account_id &&
        w.currency === c.currency &&
        w.amount_cents === cents(c.amount) &&
        Math.abs(daysBetweenIso(w.value_date, c.posted_on)) <= NOTICES_OF_ONE_WIRE_DAYS &&
        // The account's bank numbers the order in its notice as in its statement: another number is another wire.
        !w.notices.some((n) => n.reported_by === "receiving_bank" && n.reference != null && n.reference !== c.reference)
    );
    // The bank's own order number says which; else the nearest day.
    const wire =
      same.find((w) => w.notices.some((n) => n.reference === c.reference)) ??
      same.sort((a, b) => Math.abs(daysBetweenIso(a.value_date, c.posted_on)) - Math.abs(daysBetweenIso(b.value_date, c.posted_on)))[0];
    if (wire) wire.statement_row = c;
    else wires.push({ account_id: c.account_id, currency: c.currency, amount_cents: cents(c.amount), value_date: c.posted_on, notices: [], statement_row: c });
  }
}

/** Notices of one wire (same account, amount and dates within two days, one per side) grouped. */
export function groupWireNotices(notices: readonly IncomingWireNotice[], accountOf: (n: IncomingWireNotice) => number | null): Wire[] {
  const ordered = [...notices].sort(
    (a, b) =>
      a.value_date.localeCompare(b.value_date) ||
      (a.reported_by === b.reported_by ? 0 : a.reported_by === "sending_bank" ? -1 : 1) ||
      a.sent_at_chile.localeCompare(b.sent_at_chile) ||
      a.message_id.localeCompare(b.message_id)
  );
  const wires: Wire[] = [];
  for (const n of ordered) {
    const account_id = accountOf(n);
    const wire = wires.find(
      (w) =>
        w.account_id === account_id &&
        w.currency === n.currency &&
        w.amount_cents === cents(n.amount) &&
        !w.notices.some((x) => x.reported_by === n.reported_by) &&
        w.notices.every((x) => Math.abs(daysBetweenIso(x.value_date, n.value_date)) <= NOTICES_OF_ONE_WIRE_DAYS)
    );
    if (wire) {
      wire.notices.push(n);
      if (n.reported_by === "sending_bank") wire.value_date = n.value_date;
    } else {
      wires.push({ account_id, currency: n.currency, amount_cents: cents(n.amount), value_date: n.value_date, notices: [n], statement_row: null });
    }
  }
  return wires;
}

/** A wire can pay a request of this broker when no notice names another ordering customer. */
function orderedBy(wire: Wire, broker: string): boolean {
  return wire.notices.every((n) => n.ordering.name == null || n.ordering.name.toLowerCase().includes(broker));
}

type BookedWire = {
  request_message_id: string;
  broker: string;
  account_id: number;
  currency: string;
  amount_cents: number;
  requested_at: string;
  value_date: string;
  transfer_movement_id: number | null;
  fee_movement_id: number | null;
  /** The order numbers the account's statement prints for it. */
  statement_references: string[];
  notices: IncomingWireNotice[];
};

/** Every booking with what it was booked from. */
function bookedWires(notices: readonly IncomingWireNotice[]): BookedWire[] {
  const byId = new Map(notices.map((n) => [n.message_id, n]));
  const linked = db.prepare(`SELECT notice_message_id AS id FROM incoming_wire_booking_notices WHERE request_message_id = ?`);
  const references = db.prepare(`SELECT wire_reference AS r FROM foreign_account_statement_rows WHERE movement_id = ? AND wire_reference IS NOT NULL`);
  const rows = db
    .prepare(
      `SELECT b.request_message_id, b.value_date, b.transfer_movement_id, b.fee_movement_id, q.broker, q.requested_at, q.currency, q.net_amount, q.destination_account
       FROM incoming_wire_bookings b JOIN broker_withdrawal_requests q ON q.message_id = b.request_message_id ORDER BY q.requested_at, q.message_id`
    )
    .all() as (Omit<BookedWire, "account_id" | "amount_cents" | "statement_references" | "notices"> & { net_amount: number; destination_account: string })[];
  return rows.flatMap(({ net_amount, destination_account, ...b }) => {
    const account_id = accountForNumber(destination_account, b.currency, null);
    if (account_id == null) return [];
    return {
      ...b,
      account_id,
      amount_cents: cents(net_amount),
      statement_references: (references.all(b.transfer_movement_id) as { r: string }[]).map((x) => x.r),
      notices: (linked.all(b.request_message_id) as { id: string }[]).map(({ id }) => {
        const n = byId.get(id);
        if (!n) throw new Error(`booking ${b.request_message_id}: its notice ${id} is not on file`);
        return n;
      }),
    };
  });
}

/**
 * Joins each notice no booking holds to the booking of its wire, one of each bank's side per booking, as if it had
 * come before the booking did: the sending bank's value date, else the receiving bank's day, dates the transfer.
 */
function linkLateNotices(notices: readonly IncomingWireNotice[]): void {
  const link = db.prepare(`INSERT INTO incoming_wire_booking_notices (notice_message_id, request_message_id) VALUES (?, ?)`);
  // The sending bank's first: its date is the wire's, and the other side's is held to it.
  for (const side of ["sending_bank", "receiving_bank"] as const) {
    const booked = bookedWires(notices);
    const held = new Set(booked.flatMap((b) => b.notices.map((n) => n.message_id)));
    const { pairs } = pairOneToOne(
      notices.filter((n) => n.reported_by === side && !held.has(n.message_id)).sort((a, b) => a.sent_at_chile.localeCompare(b.sent_at_chile) || a.message_id.localeCompare(b.message_id)),
      booked.filter((b) => !b.notices.some((n) => n.reported_by === side)),
      {
        strategy: "nearest_global",
        accepts: (n, b) =>
          noticeAccountId(n) === b.account_id &&
          n.currency === b.currency &&
          cents(n.amount) === b.amount_cents &&
          n.value_date >= chileWallClockAt(new Date(b.requested_at)).ymd &&
          Math.abs(daysBetweenIso(n.value_date, b.value_date)) <= NOTICES_OF_ONE_WIRE_DAYS &&
          (n.ordering.name == null || n.ordering.name.toLowerCase().includes(b.broker)) &&
          // Its order number is the statement's: another number is another wire.
          (side === "sending_bank" || n.reference == null || b.statement_references.length === 0 || b.statement_references.includes(n.reference)),
        distance: (n, b) => Math.abs(daysBetweenIso(n.value_date, b.value_date)),
      }
    );
    for (const { left: n, right: b } of pairs) {
      link.run(n.message_id, b.request_message_id);
      const sent = b.notices.some((x) => x.reported_by === "sending_bank");
      if (side === "sending_bank" || !sent) restateBookingDay(b, n.value_date);
    }
  }
}

/** Dates a booking, and the movements that are on its day, on the day a late notice states. */
function restateBookingDay(b: BookedWire, valueDate: string): void {
  if (b.value_date === valueDate) return;
  const onItsDay = db.prepare(`SELECT 1 FROM movements WHERE id = ? AND occurred_on = ?`);
  if (b.transfer_movement_id != null && onItsDay.get(b.transfer_movement_id, b.value_date) !== undefined) {
    if (b.statement_references.length === 0) restateMovementDay(b.transfer_movement_id, valueDate);
    else {
      const posted = bankPostedOn(b.transfer_movement_id, b.account_id);
      redateMovementKeepingBankDay({ movementId: b.transfer_movement_id, accountId: b.account_id, occurredOn: valueDate, bankPostedOn: posted });
    }
  }
  if (b.fee_movement_id != null && onItsDay.get(b.fee_movement_id, b.value_date) !== undefined) restateMovementDay(b.fee_movement_id, valueDate);
  db.prepare(`UPDATE incoming_wire_bookings SET value_date = ? WHERE request_message_id = ?`).run(valueDate, b.request_message_id);
}

type Booking = IncomingWireBookingReport["booked"][number];

const findExistingFee = db.prepare(
  `SELECT id FROM movements
   WHERE account_id = ? AND flow_kind = 'cash_fee' AND currency = ? AND ABS(${minorAmountSql("amount_minor", "currency")} - ?) < 0.005
     AND occurred_on BETWEEN ? AND ?`
);

const findExistingTransfer = db.prepare(
  `SELECT id FROM movements
   WHERE from_account_id = ? AND to_account_id = ? AND currency = ? AND ABS(${minorAmountSql("amount_minor", "currency")} - ?) < 0.005
     AND occurred_on BETWEEN ? AND ?`
);

/**
 * Pairs every stored request without a booking with the wire that paid it, and writes the
 * transfer and the fee (a dry run is the ingest receiver's rollback).
 */
export function bookIncomingWires(today: string = chileCalendarTodayYmd()): IncomingWireBookingReport {
  const requests = (db.prepare(`SELECT ${REQUEST_COLUMNS.join(", ")} FROM broker_withdrawal_requests`).all() as WithdrawalRequest[]).sort(
    (a, b) => a.requested_at.localeCompare(b.requested_at) || a.message_id.localeCompare(b.message_id)
  );
  const notices = (db.prepare(`SELECT * FROM incoming_wire_notices`).all() as Record<string, unknown>[]).map(rowNotice);
  const bookedRequests = new Set(
    (db.prepare(`SELECT request_message_id FROM incoming_wire_bookings`).all() as { request_message_id: string }[]).map(
      (r) => r.request_message_id
    )
  );
  linkLateNotices(notices);
  const claimedNotices = new Set(
    (db.prepare(`SELECT notice_message_id FROM incoming_wire_booking_notices`).all() as { notice_message_id: string }[]).map(
      (r) => r.notice_message_id
    )
  );
  const wires = groupWireNotices(
    notices.filter((n) => !claimedNotices.has(n.message_id)),
    noticeAccountId
  );
  addStatementCredits(wires, listStatementCredits.all() as StatementCredit[]);
  const statementRows = new Map<string, StatementCredit>();
  const report: IncomingWireBookingReport = { booked: [], waiting: [], unmatched: [], ambiguous: [] };
  const used = new Set<Wire>();

  for (const r of requests) {
    if (bookedRequests.has(r.message_id)) continue;
    const toAccount = accountForNumber(r.destination_account, r.currency, null);
    if (toAccount == null) {
      report.ambiguous.push(`request ${r.message_id}: account ${r.destination_account} (${r.currency}) is not in bank_account_numbers`);
      continue;
    }
    const requestedDay = chileWallClockAt(new Date(r.requested_at)).ymd;
    const candidates = wires.filter(
      (w) =>
        !used.has(w) &&
        w.account_id === toAccount &&
        w.currency === r.currency &&
        w.amount_cents === cents(r.net_amount) &&
        w.value_date >= requestedDay &&
        w.value_date <= addDaysIso(r.due_on, WIRE_AFTER_DUE_DAYS) &&
        orderedBy(w, r.broker)
    );
    if (candidates.length === 0) {
      report.waiting.push({
        request_message_id: r.message_id,
        due_on: r.due_on,
        net_amount: r.net_amount,
        overdue: today > addDaysIso(r.due_on, OVERDUE_AFTER_DUE_DAYS),
      });
      continue;
    }
    if (candidates.length > 1) {
      report.ambiguous.push(
        `request ${r.message_id} (${r.currency.toUpperCase()} ${r.net_amount}): ${candidates.length} wires fit — ${candidates.map((w) => w.value_date).join(", ")}`
      );
      continue;
    }
    const wire = candidates[0]!;
    used.add(wire);
    if (wire.statement_row) statementRows.set(r.message_id, wire.statement_row);
    const from = brokerCashAccountIdIn(r.broker, r.currency);
    const existing = findExistingTransfer.get(
      from,
      toAccount,
      r.currency,
      r.net_amount,
      addDaysIso(wire.value_date, -EXISTING_TRANSFER_WINDOW_DAYS),
      addDaysIso(wire.value_date, EXISTING_TRANSFER_WINDOW_DAYS)
    ) as { id: number } | undefined;
    // A transfer entered by hand before this ran is the booked one; so is its fee, when entered too.
    const existingFee = existing
      ? (findExistingFee.get(
          from,
          r.currency,
          (cents(r.gross_amount) - cents(r.net_amount)) / 100,
          addDaysIso(wire.value_date, -EXISTING_TRANSFER_WINDOW_DAYS),
          addDaysIso(wire.value_date, EXISTING_TRANSFER_WINDOW_DAYS)
        ) as { id: number } | undefined)
      : undefined;
    report.booked.push({
      request_message_id: r.message_id,
      value_date: wire.value_date,
      currency: r.currency,
      net_amount: r.net_amount,
      fee_amount: (cents(r.gross_amount) - cents(r.net_amount)) / 100,
      from_account_id: from,
      to_account_id: toAccount,
      transfer_movement_id: existing?.id ?? null,
      fee_movement_id: existingFee?.id ?? null,
      already_in_ledger: existing != null,
      notices: wire.notices.map((n) => n.message_id),
    });
  }

  for (const w of wires) {
    // A statement credit no notice describes is a deposit like any other, not a mail left unread.
    if (used.has(w) || w.notices.length === 0) continue;
    report.unmatched.push({
      value_date: w.value_date,
      amount: w.amount_cents / 100,
      account_id: w.account_id,
      notices: w.notices.map((n) => n.message_id),
    });
  }

  if (report.booked.length > 0) {
    db.transaction(() => {
      for (const b of report.booked) {
        writeBooking(b, requests.find((r) => r.message_id === b.request_message_id)!, statementRows.get(b.request_message_id) ?? null);
      }
    }).immediate();
  }
  return report;
}

function writeBooking(b: Booking, r: WithdrawalRequest, listed: StatementCredit | null): void {
  const broker = r.broker === "fintual" ? "Fintual" : r.broker;
  if (b.transfer_movement_id != null) supersedeForeignStatementRows(b.transfer_movement_id);
  else if (listed != null) {
    promoteStatementCredit(b, listed);
    b.transfer_movement_id = listed.movement_id;
  } else {
    b.transfer_movement_id = insertMovement({
      fromAccountId: b.from_account_id,
      toAccountId: b.to_account_id,
      amount: b.net_amount,
      currency: b.currency,
      occurredOn: b.value_date,
      note: `${broker} · retiro en ${b.currency.toUpperCase()} a la cuenta ${r.destination_account} (${r.subject})`.slice(0, 300),
      evidence: APP_EVIDENCE,
    });
  }
  if (b.fee_amount > 0 && b.fee_movement_id == null) {
    b.fee_movement_id = insertMovement({
      accountId: b.from_account_id,
      amount: b.fee_amount,
      currency: b.currency,
      occurredOn: b.value_date,
      note: `${broker} · comisión del retiro en ${b.currency.toUpperCase()}`,
      flowKind: "cash_fee",
      evidence: APP_EVIDENCE,
    });
  }
  db.prepare(
    `INSERT INTO incoming_wire_bookings (request_message_id, value_date, transfer_movement_id, fee_movement_id)
     VALUES (?, ?, ?, ?)`
  ).run(b.request_message_id, b.value_date, b.transfer_movement_id, b.fee_movement_id);
  const link = db.prepare(`INSERT INTO incoming_wire_booking_notices (notice_message_id, request_message_id) VALUES (?, ?)`);
  for (const id of b.notices) link.run(id, b.request_message_id);
}

/** The statement's credit becomes the transfer from the broker, on the wire's value date; its note stays the bank's line. */
function promoteStatementCredit(b: Booking, listed: StatementCredit): void {
  const { note } = db.prepare(`SELECT note FROM movements WHERE id = ?`).get(listed.movement_id) as { note: string | null };
  const promoted = promoteSingleLegToTransfer(listed.movement_id, {
    fromAccountId: b.from_account_id,
    toAccountId: b.to_account_id,
    note,
    evidence: "kept",
    unitsDelta: null,
    occurredOn: null,
    flowKind: null,
  });
  if (!promoted) throw new Error(`movement ${listed.movement_id}: no statement credit to turn into the wire's transfer`);
  redateMovementKeepingBankDay({ movementId: listed.movement_id, accountId: b.to_account_id, occurredOn: b.value_date, bankPostedOn: listed.posted_on });
}

/**
 * Every stored request's pending arrival (`pendingArrivals.ts`): written once, with its accounts
 * resolved here (the broker's cash account in its currency, the destination's declared account),
 * landed on its booking's transfer once booked. Run after {@link bookIncomingWires}.
 */
export function syncWithdrawalRequestArrivals(
  today: string,
  report: PendingArrivalsApplyReport = emptyPendingArrivalsReport()
): PendingArrivalsApplyReport {
  const requests = (db.prepare(`SELECT ${REQUEST_COLUMNS.join(", ")} FROM broker_withdrawal_requests`).all() as WithdrawalRequest[]).sort(
    (a, b) => a.requested_at.localeCompare(b.requested_at) || a.message_id.localeCompare(b.message_id)
  );
  const booking = db.prepare(`SELECT transfer_movement_id FROM incoming_wire_bookings WHERE request_message_id = ?`);
  const arrivals: WithdrawalRequestArrival[] = requests.map((r) => {
    const booked = booking.get(r.message_id) as { transfer_movement_id: number | null } | undefined;
    return {
      message_id: r.message_id,
      requested_at: r.requested_at,
      subject: r.subject,
      currency: r.currency,
      net_amount: r.net_amount,
      due_on: r.due_on,
      from_account_id: accountOrNull(() => brokerCashAccountIdIn(r.broker, r.currency)),
      from_label: `${r.broker === "fintual" ? "Fintual" : r.broker} · ${r.subject}`,
      to_account_id: accountForNumber(r.destination_account, r.currency, null),
      booking: booked ? { transfer_movement_id: booked.transfer_movement_id } : null,
    };
  });
  return recordWithdrawalRequestArrivals(arrivals, today, report);
}

/** What settling the stored requests and notices did: a send's details without what the send stored. */
export type IncomingWiresSettlement = Required<Omit<BankAccountIncomingWiresApplyDetails, "received" | "new_notices">>;

/**
 * Works over the stored requests and wire notices only, whatever a send carried: books every
 * request a stored wire pays ({@link bookIncomingWires}; a request is overdue 3 days past its pay
 * day by `today`), then lands the requests' pending arrivals and notifies late ones. Run by every
 * send after it stores, and by the `incoming_wires_settle` task.
 */
export function settleIncomingWires(today: string = chileCalendarTodayYmd()): IncomingWiresSettlement {
  const bookings = bookIncomingWires(today);
  const pending_arrivals = notifyLatePendingArrivals(today, syncWithdrawalRequestArrivals(today));
  return { bookings, pending_arrivals };
}

/** `bank_account.incoming_wires`: stores the notices, then settles every stored one ({@link settleIncomingWires}). */
export function applyIncomingWires(payload: BankAccountIncomingWiresPayload): BankAccountIncomingWiresApplyDetails {
  for (const n of payload.notices) requireLoadedCurrency(n.currency, "bank_account.incoming_wires");
  const new_notices = storeIncomingWireNotices(payload.notices);
  return { received: payload.notices.length, new_notices, ...settleIncomingWires() };
}
