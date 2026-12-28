/**
 * The moment a movement happened, when a source states it (`movement_event_times`, migration 231).
 * The ledger stores dates only; a broker mail carries its send time, which orders same-day events
 * where order matters (a dollar withdrawal request against that day's purchases,
 * `foreignCashCostLots.ts`). Several mails may tell of one movement (a re-sent one): the earliest is its
 * time, then the lower message id, whichever was read first.
 */
import { db } from "./db.js";

export type MovementEventTimeSource = "broker_mail";

const stmtInsert = db.prepare(
  `INSERT INTO movement_event_times (movement_id, occurred_at, source, message_id)
   VALUES (?, ?, ?, ?)
   ON CONFLICT (movement_id) DO UPDATE SET occurred_at = excluded.occurred_at, source = excluded.source, message_id = excluded.message_id
    WHERE (excluded.occurred_at, excluded.message_id) < (occurred_at, message_id)`
);

/** ISO UTC of a timestamp with any offset; throws on one that does not parse. */
export function isoUtc(timestamp: string): string {
  const ms = Date.parse(timestamp);
  if (!Number.isFinite(ms)) throw new Error(`unparsable timestamp ${JSON.stringify(timestamp)}`);
  return new Date(ms).toISOString();
}

/** Stamps `movementId` with `occurredAt` unless an earlier mail's stamp is on it. True when written. */
export function recordMovementEventTime(
  movementId: number,
  occurredAt: string,
  source: MovementEventTimeSource,
  messageId: string
): boolean {
  return stmtInsert.run(movementId, isoUtc(occurredAt), source, messageId).changes > 0;
}

/** The mail whose time `movementId` carries, null without a stamp. */
export function eventTimeMessageId(movementId: number): string | null {
  const row = db.prepare(`SELECT message_id FROM movement_event_times WHERE movement_id = ?`).get(movementId) as { message_id: string } | undefined;
  return row?.message_id ?? null;
}

/** Every stamp, movement id → epoch ms. */
export function movementEventTimesMs(): Map<number, number> {
  const out = new Map<number, number>();
  for (const r of db.prepare(`SELECT movement_id, occurred_at FROM movement_event_times`).all() as {
    movement_id: number;
    occurred_at: string;
  }[]) {
    out.set(r.movement_id, Date.parse(r.occurred_at));
  }
  return out;
}
