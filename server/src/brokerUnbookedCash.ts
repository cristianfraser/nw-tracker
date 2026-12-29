/**
 * Money a broker's documents say entered or left its cash and that no movement holds yet: a trade whose
 * company name has no ticker, a sale of an instrument no account holds, a list that could not be written.
 * An overdraft of the cash account may be that money, so nothing is read from it before the row books
 * (`cashOpeningBalances.ts`, `foreignCashLotWalk.ts`).
 *
 * The rows are the last import's of each document (`document_key`: a mail's Message-ID, a list row's id): what
 * books, or is found on file, leaves the table the next time its document is sent, and a document that waits is
 * sent again until it does. A trade another document books first, or a person by hand, leaves with that movement: it is
 * the one of the same money within the broker's settlement window that no document of the row's own kind booked, for that
 * would be another trade ({@link dropBookedCash}, run by every settle of the broker's cash). One trade that waits both in a mail and in the
 * list is counted once. A list's own deposits and withdrawals are not here: they are left to the bank's side
 * by design and their read is not sent again, so nothing would ever take them out. The exceptions state no amount, so
 * that nothing is read from an overdraft after them: a «Retiro» whose detail was not read (it may have sold a portfolio), and
 * a day of which the list has a row nobody could read.
 */
import type { BrokerNotification } from "nw-tracker-contracts";
import { daysBetweenIso } from "nw-tracker-contracts/formats/dates";
import { db } from "./db.js";
import { toMinorIn } from "./displayUnits.js";
import { MATCH_WINDOWS } from "./matching/windows.js";

/** A mail, or a row of the broker's own list of movements. */
export type UnbookedCashDocument = "mail" | "list";

/** What the money is: the flow kind of the movement that will hold it, null for one that is a plain transfer. */
export type UnbookedCashKind = "stock_buy" | "stock_sell" | "dividend_payout" | "fx_exchange" | "savings_earnings" | "cash_fee" | null;
const KINDS: ReadonlySet<string | null> = new Set<UnbookedCashKind>(["stock_buy", "stock_sell", "dividend_payout", "fx_exchange", "savings_earnings", "cash_fee"]);

export type BrokerUnbookedCash = {
  document_key: string;
  flow_kind: UnbookedCashKind;
  occurred_on: string;
  currency: string;
  direction: "in" | "out";
  /** Null: the document states no amount. */
  amount: number | null;
};

/** Unbooked cash as the readers count it, in coins; `minor` null when the document states no amount. */
export type UnbookedCashCoins = { day: string; direction: "in" | "out"; minor: number | null };

/** How far apart two documents of a broker date one trade, and a document and its movement. */
const SAME_TRADE_DAYS = MATCH_WINDOWS.broker_settlement.daysAfter;

type StoredRow = { id: number; document_key: string; flow_kind: UnbookedCashKind; occurred_on: string; currency: string; direction: string; amount_minor: number | null };

const selOfDocument = db.prepare(
  `SELECT id, document_key, flow_kind, occurred_on, currency, direction, amount_minor FROM broker_unbooked_cash WHERE broker = ? AND document_key = ? ORDER BY id`
);
const insRow = db.prepare(
  `INSERT INTO broker_unbooked_cash (broker, document_kind, document_key, flow_kind, occurred_on, currency, direction, amount_minor) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
);
const delRow = db.prepare(`DELETE FROM broker_unbooked_cash WHERE id = ?`);
/** Whether a mail, or the broker's list, booked the movement. */
const bookedByKind: Record<UnbookedCashDocument, (movementId: number) => boolean> = (() => {
  const byMail = db.prepare(`SELECT 1 FROM movement_event_times WHERE movement_id = ? AND source = 'broker_mail'`);
  const byList = db.prepare(
    `SELECT 1 FROM movements m JOIN flow_event_times t ON t.flow_id = m.flow_id WHERE m.id = ? AND t.source = 'racional_movements'`
  );
  return { mail: (id) => byMail.get(id) != null, list: (id) => byList.get(id) != null };
})();
const selOfCash = db.prepare(
  `SELECT id, document_kind, document_key, flow_kind, occurred_on AS day, direction, amount_minor AS minor FROM broker_unbooked_cash WHERE broker = ? AND currency = ? ORDER BY occurred_on, id`
);

const identity = (r: Omit<StoredRow, "id">): string => [r.document_key, r.flow_kind ?? "", r.occurred_on, r.currency, r.direction, r.amount_minor ?? ""].join("\t");

/**
 * What `documents` leave unbooked now, in place of what they left before. Call it after their movements are written: none
 * of those is what a row that still waits is.
 */
export function recordUnbookedCash(broker: string, kind: UnbookedCashDocument, documents: ReadonlySet<string>, rows: readonly BrokerUnbookedCash[]): void {
  const wanted = rows.map((r) => {
    if (!documents.has(r.document_key)) throw new Error(`unbooked cash of ${broker}: «${r.document_key}» is no document of this import`);
    const minor = r.amount == null ? null : toMinorIn(r.amount, r.currency);
    return { document_key: r.document_key, flow_kind: r.flow_kind, occurred_on: r.occurred_on, currency: r.currency, direction: r.direction, amount_minor: minor };
  });
  db.transaction(() => {
    const missing = [...wanted];
    for (const key of documents) {
      for (const stored of selOfDocument.all(broker, key) as StoredRow[]) {
        const i = missing.findIndex((w) => identity(w) === identity(stored));
        if (i >= 0) missing.splice(i, 1);
        else delRow.run(stored.id);
      }
    }
    for (const w of missing) insRow.run(broker, kind, w.document_key, w.flow_kind, w.occurred_on, w.currency, w.direction, w.amount_minor);
  })();
}

type CashRow = UnbookedCashCoins & { id: number; document_kind: UnbookedCashDocument; document_key: string; flow_kind: UnbookedCashKind };

const near = (a: string, b: string): boolean => Math.abs(daysBetweenIso(a, b)) <= SAME_TRADE_DAYS;

/** The stored rows of a broker's cash in `currency`, one trade that a mail and the list both state once: the mail's row, with the day the list states. */
export function unbookedCashRows(broker: string, currency: string): (CashRow & { also_listed_on: string | null })[] {
  const rows = selOfCash.all(broker, currency) as CashRow[];
  const listed = rows.filter((r) => r.document_kind === "list");
  const inBoth = new Map<CashRow, CashRow>();
  for (const mail of rows.filter((r) => r.document_kind === "mail" && r.minor != null)) {
    const same = listed.filter((l) => ![...inBoth.values()].includes(l) && l.flow_kind === mail.flow_kind && l.direction === mail.direction && l.minor === mail.minor && near(l.day, mail.day));
    const nearest = same.sort((a, b) => Math.abs(daysBetweenIso(a.day, mail.day)) - Math.abs(daysBetweenIso(b.day, mail.day)))[0];
    if (nearest) inBoth.set(mail, nearest);
  }
  const dropped = new Set(inBoth.values());
  return rows.filter((r) => !dropped.has(r)).map((r) => ({ ...r, also_listed_on: inBoth.get(r)?.day ?? null }));
}

/** The unbooked money of a broker's cash in `currency`, by day; one trade that a mail and the list both state once, on its earlier day. */
export function unbookedCashOf(broker: string, currency: string): UnbookedCashCoins[] {
  return unbookedCashRows(broker, currency)
    .map((r) => ({ day: r.also_listed_on != null && r.also_listed_on < r.day ? r.also_listed_on : r.day, direction: r.direction, minor: r.minor }))
    .sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
}

/** Drops the rows whose money one of `movements` of the broker's cash is, one to one: the same kind and coins, near in days, booked by no document of the row's kind. */
export function dropBookedCash(broker: string, currency: string, movements: () => readonly { id: number; day: string; minor: number; flow_kind: string | null }[]): void {
  const rows = (selOfCash.all(broker, currency) as CashRow[]).filter((r) => r.minor != null);
  if (rows.length === 0) return;
  const taken = new Set<number>();
  const moves = movements();
  for (const r of rows) {
    const signed = r.direction === "in" ? r.minor : -r.minor!;
    const booked = moves
      .filter((m) => m.minor === signed && (KINDS.has(m.flow_kind) ? m.flow_kind : null) === r.flow_kind && !taken.has(m.id) && near(m.day, r.day) && !bookedByKind[r.document_kind](m.id))
      .sort((a, b) => Math.abs(daysBetweenIso(a.day, r.day)) - Math.abs(daysBetweenIso(b.day, r.day)) || a.id - b.id)[0];
    if (booked == null) continue;
    taken.add(booked.id);
    delRow.run(r.id);
  }
}

/** A planned row of a broker's mail, as far as its cash goes. */
type PlannedMailCash = {
  source: BrokerNotification;
  occurred_on: string;
  amount: number;
  currency: string;
  counter_amount: number | null;
  counter_currency: string | null;
  duplicate_of: number | null;
  requires_manual: string | null;
};

/** The way each notification moves the broker's own cash; the rest moves a goal's or a bank's, or none. */
function mailCashDirection(n: BrokerNotification): "in" | "out" | null {
  switch (n.kind) {
    case "sell":
    case "dividend":
    case "deposit":
      return "in";
    case "buy":
    case "portfolio_buy":
    case "wallet_funded":
    case "cash_returned":
      return "out";
    case "withdrawal_paid":
      return n.paid_to === "broker_balance" ? "in" : null;
    case "goal_investment":
      return n.funded_from === "broker_balance" ? "out" : null;
    default:
      return null;
  }
}

function mailCashKind(n: BrokerNotification): UnbookedCashKind {
  switch (n.kind) {
    case "sell":
      return "stock_sell";
    case "buy":
      return "stock_buy";
    case "dividend":
      return "dividend_payout";
    case "wallet_funded":
      return "fx_exchange";
    default:
      return null;
  }
}

/** What the rows of a broker's mails that this import leaves for later, or for a person, move in its cash. */
export function unbookedCashOfMails(planned: readonly PlannedMailCash[]): BrokerUnbookedCash[] {
  return planned.flatMap((p): BrokerUnbookedCash[] => {
    if (p.requires_manual == null || p.duplicate_of != null) return [];
    const direction = mailCashDirection(p.source);
    if (direction == null) return [];
    const row = (currency: string, way: "in" | "out", amount: number | null) => ({
      document_key: p.source.message_id,
      flow_kind: mailCashKind(p.source),
      occurred_on: p.occurred_on,
      currency,
      direction: way,
      amount: amount != null && amount > 0 ? amount : null,
    });
    const own = row(p.currency, direction, p.amount);
    // What a portfolio put in a fund comes back with its gain when it is sold, which no mail says: only the broker's list does.
    if (p.source.kind === "portfolio_buy") return [own, row(p.currency, "in", null)];
    // A conversion inside the broker: the currency it bought came in.
    return p.source.kind === "wallet_funded" && p.counter_currency != null ? [own, row(p.counter_currency, "in", p.counter_amount)] : [own];
  });
}
