/**
 * The kind of each crypto coin movement (`crypto_movement_kinds`, migration 195), read by the
 * tax-lot events. Whatever writes a coin movement records its kind: a coin movement typed by hand
 * (`POST /api/accounts/:id/movements`) through `recordHandEnteredCryptoMovementKind`, in the
 * movement's transaction.
 */
import { db } from "./db.js";
import { accountUsesCryptoMtm } from "./cryptoValuation.js";
import { InputError } from "./inputError.js";

export const CRYPTO_MOVEMENT_KINDS = [
  "buy",
  "sell",
  "swap_out",
  "swap_in",
  "coin_out",
  "coin_in",
  "send_fee",
  "round_trip_return",
] as const;
export type CryptoMovementKind = (typeof CRYPTO_MOVEMENT_KINDS)[number];

/** Records the kind of a coin movement just written, in its transaction. */
export function recordCryptoMovementKind(movementId: number, kind: CryptoMovementKind): void {
  db.prepare(`INSERT INTO crypto_movement_kinds (movement_id, kind) VALUES (?, ?)`).run(movementId, kind);
}

/** Stored kinds for the given movements; throws when one has none. */
export function loadCryptoMovementKinds(movementIds: readonly number[]): Map<number, CryptoMovementKind> {
  const out = new Map<number, CryptoMovementKind>();
  const get = db.prepare(`SELECT kind FROM crypto_movement_kinds WHERE movement_id = ?`);
  for (const id of movementIds) {
    const r = get.get(id) as { kind: CryptoMovementKind } | undefined;
    if (!r) {
      throw new Error(
        `Crypto kinds: coin movement ${id} was written without its kind (crypto_movement_kinds): whatever writes a coin movement records its kind in the same transaction`
      );
    }
    out.set(id, r.kind);
  }
  return out;
}

/**
 * The kind of a coin movement typed by hand, from the row itself (the per-row rules the Buda
 * ledger's kinds were deduced by). The form posts a coin account's single-leg rows with a flow
 * kind (`validateBrokerageMovementCreate`); in pesos, with units:
 *  - `cash_fee` that removes coin is a `send_fee` (coin lost);
 *  - `savings_earnings` that adds coin is a `round_trip_return` (coin back with no purchase on record);
 *  - `withdrawal` that removes coin is a `coin_out` (coin sent or spent, disposed of at the pesos stated).
 * Anything else has no kind the row decides — a trade is the exchange's pair of rows (the coin and
 * the wallet's pesos) and its record, which the form cannot carry — and is refused (`InputError`).
 * Written for a movement on an account valued from coin units (`accountUsesCryptoMtm`), in the
 * movement's transaction; returns the kind, or null for any other account.
 */
export function recordHandEnteredCryptoMovementKind(movementId: number): CryptoMovementKind | null {
  const row = db
    .prepare(`SELECT id, account_id, currency, units_delta, flow_kind FROM movements WHERE id = ?`)
    .get(movementId) as { id: number; account_id: number | null; currency: string; units_delta: number | null; flow_kind: string | null } | undefined;
  if (!row) throw new Error(`Crypto kinds: movement ${movementId} not found`);
  if (row.account_id == null || !accountUsesCryptoMtm(row.account_id)) return null;
  if (row.currency !== "clp") throw new InputError(`a coin movement is stated in pesos (got ${row.currency})`); // convention-ok: the exchange's coin movements are valued in pesos
  if (row.units_delta == null || !Number.isFinite(row.units_delta) || row.units_delta === 0) {
    throw new InputError("a coin movement moves coin: units_delta must be a non-zero number");
  }
  const coinIn = row.units_delta > 0;
  const kind: CryptoMovementKind | null =
    row.flow_kind === "cash_fee" && !coinIn
      ? "send_fee"
      : row.flow_kind === "savings_earnings" && coinIn
        ? "round_trip_return"
        : row.flow_kind === "withdrawal" && !coinIn
          ? "coin_out"
          : null;
  if (kind == null) {
    throw new InputError(
      `a coin movement typed as ${row.flow_kind ?? "no kind"} with coin ${coinIn ? "in" : "out"} has no tax-lot kind: by hand a coin account takes ` +
        `a fee that removes coin (cash_fee), coin back (savings_earnings) or coin sent or spent (withdrawal); a trade is the exchange's to import`
    );
  }
  recordCryptoMovementKind(row.id, kind);
  return kind;
}
