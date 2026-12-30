/**
 * When a card's listings were read (`card_listing_reads`), so that one arriving late is known for one, and the day the bank
 * dropped a purchase is the same whatever order its listings arrive in: the day of the first whole listing after the last
 * one that showed it.
 */
import { db } from "../db.js";
import { chileDayOf } from "../ccAnnulmentWriters.js";
import { billingMonthContainingPurchase, closeEvidenceForBillingMonth } from "./facturacion.js";
import { noteCardLineEvidence } from "./lineWriteSession.js";

const upsertRead = db.prepare(
  `INSERT INTO card_listing_reads (account_id, currency, read_on, last_read_at, last_complete_at) VALUES (@accountId, @currency, @day, @at, @complete)
   ON CONFLICT (account_id, currency, read_on) DO UPDATE SET
     last_read_at = MAX(last_read_at, excluded.last_read_at),
     last_complete_at = COALESCE(MAX(last_complete_at, excluded.last_complete_at), last_complete_at, excluded.last_complete_at)
   WHERE excluded.last_read_at > last_read_at OR (excluded.last_complete_at IS NOT NULL AND (last_complete_at IS NULL OR excluded.last_complete_at > last_complete_at))`
);
const selNewest = db.prepare(`SELECT MAX(last_read_at) AS at FROM card_listing_reads WHERE account_id = ?`);
const selFirstWhole = db.prepare(
  `SELECT MIN(read_on) AS day FROM card_listing_reads WHERE account_id = ? AND currency = ? AND last_complete_at > ?`
);
const upsertListed = db.prepare(
  `INSERT INTO card_annulment_last_listed (annulled_purchase_id, listed_at) VALUES (?, ?)
   ON CONFLICT (annulled_purchase_id) DO UPDATE SET listed_at = excluded.listed_at WHERE excluded.listed_at > listed_at`
);
const selListed = db.prepare(
  `SELECT a.id, a.currency, a.purchase_date, a.annulled_on, a.basis, g.listed_at FROM cc_annulled_purchases a
   JOIN card_annulment_last_listed g ON g.annulled_purchase_id = a.id WHERE a.account_id = ? AND a.bank_credit = 0 AND a.basis IN ('feed_drop', 'statement_close') ORDER BY a.id`
);
const updDrop = db.prepare(`UPDATE cc_annulled_purchases SET annulled_on = ?, basis = ? WHERE id = ?`);

/** Records a listing of `accountId` read at `observedAt`; `complete` are the currencies it proved whole. */
export function recordListingRead(accountId: number, observedAt: string, currencies: Iterable<string>, complete: ReadonlySet<string>): void {
  const day = chileDayOf(observedAt);
  for (const currency of new Set(currencies)) {
    upsertRead.run({ accountId, currency, day, at: observedAt, complete: complete.has(currency) ? observedAt : null });
  }
}

/** Whether a listing of the card read after `observedAt` was already applied. */
export function newerListingRead(accountId: number, observedAt: string): boolean {
  const { at } = selNewest.get(accountId) as { at: string | null };
  return at != null && at > observedAt;
}

/** The day of the first listing after `observedAt` that proved `currency` whole; null when none is on record. */
export function firstWholeListingAfter(accountId: number, currency: string, observedAt: string): string | null {
  return (selFirstWhole.get(accountId, currency, observedAt) as { day: string | null }).day;
}

/** An annulled purchase a listing read at `observedAt` shows. */
export function noteAnnulmentListed(annulledPurchaseId: number, observedAt: string): void {
  upsertListed.run(annulledPurchaseId, observedAt);
}

/** The day the bank closed the facturación of a purchase of `purchaseIso`, when a document states it; null while it is open. */
export function closeOfPurchase(accountId: number, purchaseIso: string): string | null {
  const close = closeEvidenceForBillingMonth(accountId, billingMonthContainingPurchase(accountId, purchaseIso));
  return close.source === "estimated" || close.source === "announced" ? null : close.close_iso;
}

/**
 * When the bank dropped a purchase last listed at `listedAt` that nothing bills: the first whole listing after that, else the
 * close of its facturación, which a later listing says nothing about. Null while neither is on record.
 */
export function droppedOn(accountId: number, p: { currency: string; purchase_date: string }, listedAt: string): { day: string; basis: "feed_drop" | "statement_close" } | null {
  const missing = firstWholeListingAfter(accountId, p.currency, listedAt);
  const close = closeOfPurchase(accountId, p.purchase_date);
  const atClose = close != null && (missing == null || missing > close);
  const day = atClose ? close : missing;
  if (day == null) return null;
  return { day: day < p.purchase_date ? p.purchase_date : day, basis: atClose ? "statement_close" : "feed_drop" };
}

type Listed = { id: number; currency: string; purchase_date: string; annulled_on: string; basis: string; listed_at: string };

/**
 * Dates each annulment an older listing showed by the listings and closes on record now. Its day moves back to an earlier
 * proof, and on only when a listing showed the purchase after it: a later proof alone says that the listing which dated it
 * is from before this record.
 */
export function redateListedAnnulments(accountId: number): void {
  for (const a of selListed.all(accountId) as Listed[]) {
    const drop = droppedOn(accountId, a, a.listed_at);
    if (drop == null || (drop.day > a.annulled_on && chileDayOf(a.listed_at) < a.annulled_on)) continue;
    if (drop.day === a.annulled_on && drop.basis === a.basis) continue;
    updDrop.run(drop.day, drop.basis, a.id);
    noteCardLineEvidence(accountId, drop.day < a.annulled_on ? drop.day : a.annulled_on);
  }
}
