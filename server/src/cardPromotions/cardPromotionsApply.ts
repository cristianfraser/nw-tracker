/**
 * The bank's «cuotas sin interés en todo» promotions (`card.promotions`, migration 415,
 * docs/history/santander-promos-calendar-plan.md §3). One row per promotion a page stated; nothing is
 * deleted when a read misses it, and a read that names none (`promo: null`) writes nothing.
 *
 * - The same wording read again while its promotion is still running keeps its stored dates and
 *   bumps `last_seen_at`, once per Chile day (a yearless sentence must not move the days it was first read as). A
 *   promotion whose last day is before the read day is over: the same wording back a year later is
 *   a new promotion, a new row.
 * - A new wording is a new row, so a promotion extended in place on one address (10-05 → 07
 *   became 10-05 → 11) is two rows of that `source_url`; the same last day under another wording
 *   only bumps the row it collides with.
 */
import type { CardPromotionsApplyDetails, CardPromotionsPayload } from "nw-tracker-contracts";
import { chileWallClockAt } from "../chileDate.js";
import { db } from "../db.js";
import { InputError } from "../inputError.js";

export function applyCardPromotions(p: CardPromotionsPayload): CardPromotionsApplyDetails {
  const promo = p.promo;
  if (promo == null) return { outcome: "none", promotion_id: null };
  const seenAt = new Date(p.read_at).toISOString();
  const readDay = chileWallClockAt(new Date(p.read_at)).ymd;
  // The step sends an ended promo as none (`promoEnded`); one stored here would start after it ends
  // when its first day is the day it was seen, which the calendar refuses.
  if (promo.valid_until < readDay) {
    throw new InputError(`card.promotions: the promotion ended on ${promo.valid_until}, before the read on ${readDay}`);
  }
  const update = db.prepare(`UPDATE card_promotions SET last_seen_at = ? WHERE id = ?`);
  // `last_seen_at` moves once per Chile day at most: the table is write-logged, and an hourly
  // rewrite would drop the page caches every hour for nothing that shows.
  const bump = (row: { id: number; last_seen_at: string }): void => {
    if (chileWallClockAt(new Date(row.last_seen_at)).ymd < readDay) update.run(seenAt, row.id);
  };

  const sameWording = db
    .prepare(`SELECT id, valid_until, last_seen_at FROM card_promotions WHERE issuer = ? AND source_url = ? AND raw_text = ? ORDER BY id DESC LIMIT 1`)
    .get(p.issuer, p.source_url, promo.raw_text) as { id: number; valid_until: string; last_seen_at: string } | undefined;
  if (sameWording && sameWording.valid_until >= readDay) {
    bump(sameWording);
    return { outcome: "seen", promotion_id: sameWording.id };
  }

  const sameEnd = db
    .prepare(`SELECT id, last_seen_at FROM card_promotions WHERE issuer = ? AND source_url = ? AND valid_until = ?`)
    .get(p.issuer, p.source_url, promo.valid_until) as { id: number; last_seen_at: string } | undefined;
  if (sameEnd) {
    bump(sameEnd);
    return { outcome: "seen", promotion_id: sameEnd.id };
  }

  const id = db
    .prepare(
      `INSERT INTO card_promotions (issuer, source_url, title, installments, valid_from, valid_until, raw_text, first_seen_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(p.issuer, p.source_url, promo.title, promo.installments, promo.valid_from, promo.valid_until, promo.raw_text, seenAt, seenAt).lastInsertRowid;
  return { outcome: "inserted", promotion_id: Number(id) };
}
