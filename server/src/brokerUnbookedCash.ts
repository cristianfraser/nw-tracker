/**
 * Money a broker's documents say entered or left its cash and that no movement holds yet: a trade whose
 * company name has no ticker, a sale of an instrument no account holds, a list that could not be written.
 * An overdraft of the cash account may be that money, so nothing is read from it before the row books
 * (`cashOpeningBalances.ts`, `foreignCashLotWalk.ts`).
 *
 * The rows are the last import's of each document (`document_key`: a mail's Message-ID, a list row's id): what
 * books, or is found on file, leaves the table the next time its document is sent, and a document that waits is
 * sent again until it does. A list's own deposits and withdrawals are not here: they are left to the bank's side
 * by design and their read is not sent again, so nothing would ever take them out.
 */
import type { BrokerNotification } from "nw-tracker-contracts";
import { db } from "./db.js";
import { toMinorIn } from "./displayUnits.js";

export type BrokerUnbookedCash = {
  document_key: string;
  occurred_on: string;
  currency: string;
  direction: "in" | "out";
  /** Null: the document states no amount. */
  amount: number | null;
};

/** Unbooked cash as the readers count it, in coins; `minor` null when the document states no amount. */
export type UnbookedCashCoins = { day: string; direction: "in" | "out"; minor: number | null };

type StoredRow = { id: number; document_key: string; occurred_on: string; currency: string; direction: string; amount_minor: number | null };

const selOfDocument = db.prepare(
  `SELECT id, document_key, occurred_on, currency, direction, amount_minor FROM broker_unbooked_cash WHERE broker = ? AND document_key = ? ORDER BY id`
);
const insRow = db.prepare(
  `INSERT INTO broker_unbooked_cash (broker, document_key, occurred_on, currency, direction, amount_minor) VALUES (?, ?, ?, ?, ?, ?)`
);
const delRow = db.prepare(`DELETE FROM broker_unbooked_cash WHERE id = ?`);
const selOfCash = db.prepare(
  `SELECT occurred_on AS day, direction, amount_minor AS minor FROM broker_unbooked_cash WHERE broker = ? AND currency = ? ORDER BY occurred_on, id`
);

const identity = (r: Omit<StoredRow, "id">): string => [r.document_key, r.occurred_on, r.currency, r.direction, r.amount_minor ?? ""].join("\t");

/** What `documents` leave unbooked now, in place of what they left before; a document that leaves the same writes nothing. */
export function recordUnbookedCash(broker: string, documents: ReadonlySet<string>, rows: readonly BrokerUnbookedCash[]): void {
  const wanted = rows.map((r) => {
    if (!documents.has(r.document_key)) throw new Error(`unbooked cash of ${broker}: «${r.document_key}» is no document of this import`);
    const minor = r.amount == null ? null : toMinorIn(r.amount, r.currency);
    return { document_key: r.document_key, occurred_on: r.occurred_on, currency: r.currency, direction: r.direction, amount_minor: minor };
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
    for (const w of missing) insRow.run(broker, w.document_key, w.occurred_on, w.currency, w.direction, w.amount_minor);
  })();
}

/** The unbooked money of a broker's cash in `currency`, by day. */
export function unbookedCashOf(broker: string, currency: string): UnbookedCashCoins[] {
  return selOfCash.all(broker, currency) as UnbookedCashCoins[];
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

/** What the rows of a broker's mails that this import leaves for later, or for a person, move in its cash. */
export function unbookedCashOfMails(planned: readonly PlannedMailCash[]): BrokerUnbookedCash[] {
  return planned.flatMap((p): BrokerUnbookedCash[] => {
    if (p.requires_manual == null || p.duplicate_of != null) return [];
    const direction = mailCashDirection(p.source);
    if (direction == null) return [];
    const row = (currency: string, way: "in" | "out", amount: number | null) => ({
      document_key: p.source.message_id,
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
