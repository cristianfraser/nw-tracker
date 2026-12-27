/**
 * A hand-entered movement (`POST /api/accounts/:id/movements`), as one function: the route and a
 * condition-triage fix (`conditionTriage/apply.ts`) write through it, so a fix is exactly what the
 * user would have typed.
 */
import { savingsRowKindFields } from "nw-tracker-contracts/dto/savingsRows";
import type { MovementCreateBody } from "nw-tracker-contracts/requests/movements";
import { accountRowForId } from "./accountRowForMovement.js";
import { accountBucketKindSlug } from "./accountBucket.js";
import { isCheckingLedgerAnchorNote } from "./checkingCartolaBalances.js";
import { guardCheckingLedgerWrite, type CheckingLedgerDrift } from "./checkingLedgerWriteGuard.js";
import { supersedeForeignStatementRows } from "./foreignAccountRows.js";
import { supersedeImportedCheckingRowsForTransfer } from "./checkingTransferLegReconcile.js";
import { recordHandEnteredCryptoMovementKind } from "./cryptoMovementKinds.js";
import { cryptoEquityTickerForAccount } from "./cryptoValuation.js";
import { db } from "./db.js";
import { isHomeCurrency } from "./displayUnits.js";
import { InputError } from "./inputError.js";
import { validateMovementCreate } from "./movementUnitsPolicy.js";
import { insertMovement } from "./movementWrites.js";
import { HOUSING_SAVINGS_KIND } from "./monthPrecisionAccountKinds.js";
import { insertSavingsRow, savingsRowKindOfInput } from "./savingsRows.js";

/**
 * The ledger already disagreed with its cartolas before this write (not the write's doing):
 * reported beside the result, and logged.
 */
function driftField(drift: CheckingLedgerDrift[]): { checking_ledger_drift?: CheckingLedgerDrift[] } {
  if (drift.length === 0) return {};
  for (const d of drift) {
    console.warn(`account ${d.account_id}: the ledger disagrees with its cartolas (anchor on file ${d.stored_anchor_clp}, derived ${d.derived_anchor_clp})`);
  }
  return { checking_ledger_drift: drift };
}

/** What a created movement states (a condition-triage fix keeps it to undo the fix safely). */
export type MovementCreateWrite = {
  account_id: number;
  occurred_on: string;
  flow_kind: string | null;
  amount: number;
  currency: string;
  units: number | null;
};

export type MovementCreateOutcome =
  | { ok: true; id: number; write: MovementCreateWrite; body: Record<string, unknown> & { id: number } }
  | { ok: false; status: number; error: string };

export function createMovementForAccount(accountId: number, input: MovementCreateBody): MovementCreateOutcome {
  const account = accountRowForId(accountId);
  if (!account) return { ok: false, status: 404, error: "Account not found." };
  const validated = validateMovementCreate(account, input, accountId);
  if (!validated.ok) return { ok: false, status: validated.status, error: validated.error };
  const ownSavingsRow = validated.mode === "standard" && accountBucketKindSlug(account.bucket_slug) === HOUSING_SAVINGS_KIND;
  if (input.interest_part != null && !ownSavingsRow) {
    throw new InputError("interest_part is for a housing savings account's own credit, with no other account");
  }
  const write = (v: { occurred_on: string; flow_kind?: string | null; amount: number; currency: string; units_delta: number | null }): MovementCreateWrite => ({
    account_id: accountId,
    occurred_on: v.occurred_on,
    flow_kind: v.flow_kind ?? null,
    amount: v.amount,
    currency: v.currency,
    units: v.units_delta,
  });
  if (validated.mode === "transfer") {
    // A coin account's tax lots read single-leg rows with their kind only (`loadCryptoTaxLotEvents`
    // throws on any transfer touching it): no transfer is written to a coin account.
    for (const end of [validated.from_account_id, validated.to_account_id]) {
      if (cryptoEquityTickerForAccount(end) != null) {
        throw new InputError(
          `account ${end} holds coin: its tax lots read single-leg rows only, so a transfer (a trade against cash included) cannot be written to it; a coin trade is the exchange's to import`
        );
      }
    }
    // The transfer, the bank rows it supersedes and the ledger check in one transaction: a hand
    // transfer that changes a balance a cartola on file states is refused (`checkingLedgerWriteGuard.ts`).
    const { result, drift } = guardCheckingLedgerWrite([validated.from_account_id, validated.to_account_id], validated.occurred_on, () => {
      const id = insertMovement({
        fromAccountId: validated.from_account_id,
        toAccountId: validated.to_account_id,
        amount: validated.amount,
        currency: validated.currency,
        counterAmount: validated.counter_amount,
        counterCurrency: validated.counter_currency,
        occurredOn: validated.occurred_on,
        note: validated.note,
        unitsDelta: validated.units_delta,
        counterUnitsDelta: validated.counter_units_delta,
        flowKind: validated.flow_kind,
      });
      // Reverse dedup: if a matching checking bank row was already imported, this transfer supersedes it.
      // A foreign account's rows are its statement's (`foreignAccountStatements.ts`).
      const superseded = isHomeCurrency(validated.currency)
        ? supersedeImportedCheckingRowsForTransfer(id, validated.from_account_id, validated.to_account_id, validated.amount, validated.occurred_on)
        : { removed_ids: supersedeForeignStatementRows(id) };
      return { id, superseded };
    });
    return {
      ok: true,
      id: result.id,
      write: write(validated),
      body: {
        id: result.id,
        from_account_id: validated.from_account_id,
        to_account_id: validated.to_account_id,
        units_delta: validated.units_delta,
        counter_units_delta: validated.counter_units_delta,
        flow_kind: validated.flow_kind,
        superseded_imported_checking_ids: result.superseded.removed_ids,
        ...driftField(drift),
      },
    };
  }
  if (validated.mode === "brokerage") {
    // A coin movement (a coin account takes these kinds) records its tax-lot kind with it, in one
    // transaction (`recordHandEnteredCryptoMovementKind`); the position page and tax facts read it.
    const { id, crypto_kind } = db.transaction(() => {
      const id = insertMovement({
        accountId,
        amount: validated.amount,
        currency: validated.currency,
        occurredOn: validated.occurred_on,
        note: validated.note,
        unitsDelta: validated.units_delta,
        flowKind: validated.flow_kind,
      });
      return { id, crypto_kind: recordHandEnteredCryptoMovementKind(id) };
    })();
    return { ok: true, id, write: write(validated), body: { id, units_delta: validated.units_delta, flow_kind: validated.flow_kind, ...(crypto_kind ? { crypto_kind } : {}) } };
  }
  const { amount, currency, occurred_on, note, units_delta } = validated;
  if (ownSavingsRow) {
    const kind = savingsRowKindOfInput(input);
    const { flow_kind, interest_part } = savingsRowKindFields(kind);
    const id = insertSavingsRow({ accountId, amount, currency, occurredOn: occurred_on, note, unitsDelta: units_delta }, kind);
    return { ok: true, id, write: write({ ...validated, flow_kind }), body: { id, units_delta, flow_kind, ...(interest_part != null ? { interest_part } : {}) } };
  }
  const insert = () => insertMovement({ accountId, amount, currency, occurredOn: occurred_on, note, unitsDelta: units_delta });
  // The anchor row itself is not judged against the anchor; any other movement on a cash cartola
  // account is refused when it changes a balance a cartola on file states.
  const { result: id, drift } = isCheckingLedgerAnchorNote(note) ? { result: insert(), drift: [] } : guardCheckingLedgerWrite([accountId], occurred_on, insert);
  return { ok: true, id, write: write({ ...validated, flow_kind: null }), body: { id, units_delta, ...driftField(drift) } };
}
