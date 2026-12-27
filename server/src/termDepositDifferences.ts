/**
 * What a renewal added to a deposit or took out of it, as the transfer with checking it was.
 *
 * The bank charges (or credits) only the difference between the deposit that ended and the one that began. The deposit
 * account has a row for each whole one, so the larger holds the line's pesos and the ones that stayed. Pairing it with the
 * line takes the line's pesos off the row into a row of their own, which becomes the transfer
 * (`movementMirrorConvert.ts`): what is left equals the other row, a renewal with no bank line. No balance moves.
 *
 * `term_deposit_differences` says which row each transfer came off, and an undo gives the pesos back to it. The row keeps
 * its id all along, so its deposit's mark and a person's refusal stay on it.
 */
import { db } from "./db.js";
import { InputError } from "./inputError.js";
import { holdsAssignment } from "./interchangeableRows.js";
import { minorAmountSql } from "./moneySql.js";
import { deleteMovements, insertMovement, restateMovementAmount } from "./movementWrites.js";

/** Each transfer that is a difference, with the row it came off. */
export function differenceRows(): Map<number, number> {
  const rows = db.prepare(`SELECT transfer_movement_id, row_movement_id FROM term_deposit_differences`).all() as { transfer_movement_id: number; row_movement_id: number }[];
  return new Map(rows.map((r) => [r.transfer_movement_id, r.row_movement_id]));
}

type Row = { account_id: number; amount: number; currency: string; occurred_on: string; note: string | null; flow_kind: string | null };

function rowOf(id: number): Row {
  const row = db
    .prepare(`SELECT account_id, ${minorAmountSql("amount_minor", "currency")} AS amount, currency, occurred_on, note, flow_kind FROM movements WHERE id = ? AND account_id IS NOT NULL`)
    .get(id) as Row | undefined;
  if (!row) throw new Error(`term deposits: movement ${id} is no row of one account`);
  return row;
}

const restate = (id: number, row: Row, amount: number): void => restateMovementAmount(id, { amount, currency: row.currency, occurredOn: row.occurred_on, note: row.note });

/** Takes `pesos` off the row into a row of their own, of the same day and direction; returns its id. */
export function takeDifferenceOff(rowId: number, pesos: number): number {
  const row = rowOf(rowId);
  if (!(pesos > 0 && pesos < Math.abs(row.amount))) throw new Error(`term deposits: ${pesos} is no part of movement ${rowId} (${row.amount})`);
  const amount = Math.sign(row.amount) * pesos;
  restate(rowId, row, row.amount - amount);
  return insertMovement({ accountId: row.account_id, amount, currency: row.currency, occurredOn: row.occurred_on, note: row.note, flowKind: row.flow_kind });
}

export function recordDifference(transferId: number, rowId: number): void {
  db.prepare(`INSERT INTO term_deposit_differences (transfer_movement_id, row_movement_id) VALUES (?, ?)`).run(transferId, rowId);
}

/** Gives the pesos of `partId`, a transfer's leg again, back to the row they came off. */
export function giveDifferenceBack(rowId: number, partId: number): void {
  // The leg goes, and with it whatever is on its flow: the undo gave all of that to the checking leg.
  if (holdsAssignment(partId)) throw new InputError(`the difference of movement ${rowId} has something filed on it: take that off before undoing the pair`, 409);
  const row = rowOf(rowId);
  const part = rowOf(partId);
  if (part.account_id !== row.account_id) throw new Error(`term deposits: movement ${partId} is not on the account of ${rowId}`);
  restate(rowId, row, row.amount + part.amount);
  deleteMovements([partId]);
}
