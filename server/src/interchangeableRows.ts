/**
 * Whether equal rows of one account are the same but for their place in the statement. N of them against N
 * on another account can then be paired in statement order: every choice leaves the same ledger. Anything
 * that tells one from another, or that the choice would move (something filed on it, a link, a record
 * naming it, a refused pair), leaves them for a person.
 */
import { db } from "./db.js";
import { CHECKING_INTERNAL_TRANSFER_CC_EXPENSE_SLUG } from "./ccExpenseCategories.js";
import { movementFlowId } from "./flows/flowIdentity.js";
import { FLOW_HOLDING_TABLES } from "./flows/flowTriggerSpecs.js";
import { movementRecordsNaming } from "./movementWrites.js";

/** Whether anything but the category «internal transfer», which the category rules write and a conversion agrees with, is filed on the movement. */
export function holdsAssignment(movementId: number): boolean {
  const flowId = movementFlowId(movementId);
  const filed = [...FLOW_HOLDING_TABLES, "flow_links"].some((table) => {
    const other =
      table === "flow_categories" ? `AND category_id NOT IN (SELECT id FROM cc_expense_categories WHERE slug = '${CHECKING_INTERNAL_TRANSFER_CC_EXPENSE_SLUG}')` : "";
    return db.prepare(`SELECT 1 FROM ${table} WHERE flow_id = ? ${other}`).get(flowId) != null;
  });
  return filed || db.prepare(`SELECT 1 FROM flow_links WHERE counterpart_flow_id = ?`).get(flowId) != null;
}

/** Records a conversion or its undo would lose with the row. A mail's pairing and the record of a row written from one follow it. */
export function recordsLost(movementId: number): string[] {
  const records = movementRecordsNaming(movementId).filter((t) => t !== "movement_transfer_notices" && t !== "transfer_notice_movements");
  // The mail of a deposit booked on its goal alone: without it the mail would book the deposit again.
  if (db.prepare(`SELECT 1 FROM broker_deposit_mail_claims WHERE movement_id = ?`).get(movementId) != null) records.push("broker_deposit_mail_claims");
  return records;
}

/** Whether a person refused a pair of the row. */
export function namedByRefusal(movementId: number): boolean {
  return db.prepare(`SELECT 1 FROM movement_mirror_pair_rejections WHERE out_movement_id = ? OR in_movement_id = ?`).get(movementId, movementId) != null;
}

export type SameRow = {
  id: number;
  account_id: number;
  occurred_on: string;
  units_delta: number | null;
  note: string | null;
};

/**
 * Whether the rows state the same. `statedOf`: the bank's text, its document number, its day and whom it
 * names, for a row a bank lists; null for any other, which its note describes.
 */
export function statedAlike<L extends SameRow>(rows: readonly L[], statedOf: (row: L) => string | null): boolean {
  return new Set(rows.map((r) => JSON.stringify([r.account_id, r.occurred_on, r.units_delta ?? 0, statedOf(r) ?? ["note", r.note]]))).size === 1;
}

/** Whether nothing on file is about this row and not its equals. */
export function nothingFiled(movementId: number): boolean {
  return !holdsAssignment(movementId) && recordsLost(movementId).length === 0 && !namedByRefusal(movementId);
}

export function interchangeableRows<L extends SameRow>(rows: readonly L[], statedOf: (row: L) => string | null): boolean {
  return statedAlike(rows, statedOf) && rows.every((r) => nothingFiled(r.id));
}

/** Rows of one account and day in the order their document lists them; rows of a listing, which states none, as they were written. */
export function inStatementOrder<L extends { id: number }>(rows: readonly L[]): L[] {
  const position = new Map(
    rows.map((r) => [
      r.id,
      (db.prepare(`SELECT stated_position AS p FROM flow_evidence WHERE source_table = 'movements' AND source_row_id = ?`).get(r.id) as { p: number | null } | undefined)?.p ?? 0,
    ])
  );
  return [...rows].sort((a, b) => (position.get(a.id) ?? 0) - (position.get(b.id) ?? 0) || a.id - b.id);
}
