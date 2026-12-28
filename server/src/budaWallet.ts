import { loadBudaBufferAccountId, loadCryptoCoinAccountIdsFundedByBuda } from "./budaAccounts.js";
import { db } from "./db.js";
import { stripCheckingBranchPrefix } from "./checkingDescriptionPredicates.js";

export { loadBudaBufferAccountId, loadCryptoCoinAccountIdsFundedByBuda };

/** Records what a movement of the exchange's peso wallet is, in the transaction that writes it. */
export function recordBudaWalletMovementKind(movementId: number, kind: "abono" | "retiro" | "buy" | "sell"): void {
  db.prepare(`INSERT INTO buda_wallet_movement_kinds (movement_id, kind) VALUES (?, ?)`).run(movementId, kind);
}

/** {@link recordBudaWalletMovementKind} for a row on file that a person typed, which has none. */
export function recordBudaWalletMovementKindIfNone(movementId: number, kind: "abono" | "retiro"): void {
  if (db.prepare(`SELECT 1 FROM buda_wallet_movement_kinds WHERE movement_id = ?`).get(movementId) === undefined) recordBudaWalletMovementKind(movementId, kind);
}

/**
 * Checking inflow that is a Buda buffer withdrawal (retiro) returning to checking. Buda pays out
 * under its commercial names — "BUDA COM SPA" today, "SURBTC SPA" historically (Buda's old brand).
 * No bank identity of Buda is on file, so this name is what says the wire is Buda's (`flowsCheckingInflows.ts`).
 */
const BUDA_CHECKING_WITHDRAWAL_RE = /\b(?:BUDA\s+COM|SURBTC)\b/i;

export function checkingCreditLooksLikeBudaRetiro(description: string): boolean {
  return BUDA_CHECKING_WITHDRAWAL_RE.test(description.trim());
}

/** A transfer to Buda: its commercial names, or the short one its owner gave the payee. */
const TRANSFER_TO_BUDA_RE = /^transf\b\.?\s+(?:a\s+)?(?:BUDA|SURBTC)\b/i;

/** The other direction of {@link checkingCreditLooksLikeBudaRetiro}: a debit whose printed payee is Buda. */
export function checkingDebitPrintsBuda(description: string): boolean {
  return TRANSFER_TO_BUDA_RE.test(stripCheckingBranchPrefix(description));
}
