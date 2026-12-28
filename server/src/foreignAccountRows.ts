/**
 * Which movement on file a line of a foreign-currency bank account is: a statement's line
 * (`foreignAccountStatements.ts`) or the site listing's (`foreignAccountMovementsConfirm.ts`), both
 * through this one rule, so whichever document comes second confirms the row instead of adding it.
 *
 * A transfer touching the account goes first (`findMatchingTransferLegId`), then a row on the account
 * alone: one a person entered or an earlier document wrote. A row whose bank day is known, because a
 * bank document wrote it or posted it, is only that day's; any other fits the bank-day window.
 */
import { bankDateMatchesTransferDate, claimTransferLegForBankRow, findMatchingTransferLegId } from "./checkingTransferLegReconcile.js";
import { db } from "./db.js";
import { toMinorIn } from "./displayUnits.js";
import { movementSourceKindInSql } from "./flows/flowEvidence.js";
import { movementArrival, movementArrivesAs } from "./flows/flowFirstSeen.js";
import { MOVEMENT_AMOUNT_COLUMNS_SQL } from "./movementAmounts.js";
import { BANK_POSTED_ON_SQL, BANK_POSTING_JOIN_SQL } from "./movementBankPostings.js";
import { deleteMovements, repointMovementReferences } from "./movementWrites.js";
import { statedMovementOrder } from "./sameDayOrder.js";
import { signedNativeDeltaForAccountMovement, type MovementTransferRow } from "./movementTransfer.js";
import { bankLineOf } from "./movementListingFacts.js";

export type ForeignAccountRow = MovementTransferRow & {
  id: number;
  /** The day the bank posted it, or its own when none is recorded. */
  bank_day: string;
  /** Whether a bank document wrote it or stated its day. */
  bank_day_known: number;
  /** What it moves on the account, signed, in the currency's coins. */
  signed_minor: number;
};

/** Every movement that touches the account, by bank day. */
export function foreignAccountRows(accountId: number, currency: string): ForeignAccountRow[] {
  const rows = db
    .prepare(
      `SELECT m.id, m.account_id, m.from_account_id, m.to_account_id, ${MOVEMENT_AMOUNT_COLUMNS_SQL}, m.occurred_on, m.note, m.units_delta, m.flow_kind,
              ${BANK_POSTED_ON_SQL} AS bank_day,
              (bp.posted_on IS NOT NULL OR ${movementSourceKindInSql("m", ["cartola"])}) AS bank_day_known
       FROM movements m ${BANK_POSTING_JOIN_SQL}
       WHERE m.account_id = ? OR m.from_account_id = ? OR m.to_account_id = ?
       ORDER BY bank_day, m.id`
    )
    .all(accountId, accountId, accountId, accountId) as Omit<ForeignAccountRow, "signed_minor">[];
  return rows.map((r) => ({ ...r, signed_minor: toMinorIn(signedNativeDeltaForAccountMovement(r, accountId, currency), currency) }));
}

/** The movement a bank line of `signed` on `bankDay` is, not yet `consumed`, or null. */
export function findForeignAccountRow(accountId: number, currency: string, bankDay: string, signed: number, consumed: Set<number>): number | null {
  const leg = findMatchingTransferLegId(accountId, currency, bankDay, signed, consumed);
  if (leg != null) return leg;
  const target = toMinorIn(signed, currency);
  const fits = foreignAccountRows(accountId, currency).filter(
    (r) =>
      r.account_id === accountId &&
      r.signed_minor === target &&
      !consumed.has(r.id) &&
      r.flow_kind !== "opening_balance" &&
      (r.bank_day_known ? r.bank_day === bankDay : bankDateMatchesTransferDate(bankDay, r.bank_day))
  );
  // The nearest day, as a transfer leg is chosen; a row the bank already stated before one it did not.
  const order = statedMovementOrder();
  fits.sort((a, b) => b.bank_day_known - a.bank_day_known || b.bank_day.localeCompare(a.bank_day) || order(a.id, b.id));
  return fits[0]?.id ?? null;
}

/**
 * A transfer written after the statement that lists its money (one a person enters) takes that
 * line's place: the row the statement wrote on the account alone goes, and what names it moves to the
 * transfer. Only when exactly one line fits. Returns the rows removed.
 */
export function supersedeForeignStatementRows(transferId: number): number[] {
  const m = db
    .prepare(`SELECT from_account_id, to_account_id, occurred_on, ${MOVEMENT_AMOUNT_COLUMNS_SQL} FROM movements m WHERE id = ?`)
    .get(transferId) as MovementTransferRow;
  const removed: number[] = [];
  for (const accountId of [m.from_account_id, m.to_account_id]) {
    if (accountId == null) continue;
    const lines = db
      .prepare(
        `SELECT r.movement_id AS id, r.posted_on, r.amount_minor, r.currency FROM foreign_account_statement_rows r JOIN movements o ON o.id = r.movement_id
         WHERE o.account_id = ? AND NOT EXISTS (SELECT 1 FROM foreign_account_statement_rows mine JOIN foreign_account_statements s ON s.id = mine.statement_id WHERE mine.movement_id = ? AND s.account_id = o.account_id)`
      )
      .all(accountId, transferId) as { id: number; posted_on: string; amount_minor: number; currency: string }[];
    const mine = lines.filter(
      (l) =>
        toMinorIn(signedNativeDeltaForAccountMovement({ ...m, account_id: null }, accountId, l.currency), l.currency) === l.amount_minor &&
        bankDateMatchesTransferDate(l.posted_on, m.occurred_on)
    );
    if (mine.length !== 1) continue;
    const line = mine[0]!;
    const listed = bankLineOf(line.id, db);
    movementArrivesAs(transferId, movementArrival(line.id));
    repointMovementReferences(line.id, transferId);
    deleteMovements([line.id]);
    claimTransferLegForBankRow(transferId, accountId, line.posted_on, listed);
    removed.push(line.id);
  }
  return removed;
}
