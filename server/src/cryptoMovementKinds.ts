/**
 * The kind of each crypto coin movement (`crypto_movement_kinds`, migration 195), read by the
 * tax-lot events. The importer that writes a coin movement records its kind.
 */
import { db } from "./db.js";

export const CRYPTO_MOVEMENT_KINDS = [
  "buy",
  "sell",
  "swap_out",
  "swap_in",
  "coin_out",
  "send_fee",
  "round_trip_return",
] as const;
export type CryptoMovementKind = (typeof CRYPTO_MOVEMENT_KINDS)[number];

/** Stored kinds for the given movements; throws when one has none. */
export function loadCryptoMovementKinds(movementIds: readonly number[]): Map<number, CryptoMovementKind> {
  const out = new Map<number, CryptoMovementKind>();
  const get = db.prepare(`SELECT kind FROM crypto_movement_kinds WHERE movement_id = ?`);
  for (const id of movementIds) {
    const r = get.get(id) as { kind: CryptoMovementKind } | undefined;
    if (!r) throw new Error(`Crypto kinds: movement ${id} has no kind — the importer that writes a coin movement must record its kind`);
    out.set(id, r.kind);
  }
  return out;
}
