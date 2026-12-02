/**
 * Purchase notes on the flow (migration 287, docs/untangle-flow-identity.md): a note sits on a flow,
 * portion and piece with the account it was written under. Readers still ask by (account, key);
 * this module is the one place that reads and writes the table under that shape.
 *
 * A row also carries `declines_auto_category` (migration 411): the user cleared the purchase to
 * «Sin clasificar», so no automatic category is filed on it again. A row holding only that flag
 * has empty `notes`, which every reader treats as no note.
 */
import type { Database } from "better-sqlite3";
import { db } from "../db.js";
import { keyedRowsSql, keyTarget, TARGET_WHERE, targetParams } from "./flowKeyedAssignments.js";

/** The notes as `cc_expense_purchase_notes` held them: `purchase_key`, `account_id`, `notes`, `updated_at`. */
export const FLOW_NOTES_SQL = `(SELECT * FROM ${keyedRowsSql("flow_notes", ["account_id", "notes", "updated_at"])} WHERE notes <> '')`;

/** The note the purchase a key names carries under `accountId` (undefined when none). */
export function getFlowNote(accountId: number, purchaseKey: string, dbHandle: Database = db): string | undefined {
  const at = keyTarget(purchaseKey, false, dbHandle);
  if (!at) return undefined;
  const row = dbHandle
    .prepare(`SELECT notes FROM flow_notes WHERE ${TARGET_WHERE} AND account_id = ?`)
    .get(...targetParams(at), accountId) as { notes: string } | undefined;
  return row != null && row.notes !== "" ? row.notes : undefined;
}

/** Writes (or replaces) the note of the purchase a key names; the key must name a row. */
export function setFlowNote(accountId: number, purchaseKey: string, notes: string, dbHandle: Database = db): void {
  const at = keyTarget(purchaseKey, true, dbHandle);
  dbHandle
    .prepare(
      `INSERT INTO flow_notes (flow_id, portion, piece_seq, account_id, notes, updated_at)
       VALUES (?, ?, ?, ?, ?, datetime('now'))
       ON CONFLICT(flow_id, portion, piece_seq) DO UPDATE SET
         account_id = excluded.account_id,
         notes = excluded.notes,
         updated_at = excluded.updated_at`
    )
    .run(...targetParams(at), accountId, notes);
}

/** Replaces the text of an existing note (nothing when there is none). */
export function updateFlowNote(accountId: number, purchaseKey: string, notes: string, dbHandle: Database = db): void {
  const at = keyTarget(purchaseKey, false, dbHandle);
  if (!at) return;
  dbHandle
    .prepare(`UPDATE flow_notes SET notes = ?, updated_at = datetime('now') WHERE ${TARGET_WHERE} AND account_id = ?`)
    .run(notes, ...targetParams(at), accountId);
}

/** Deletes the note of the purchase a key names under `accountId` (a declined-category flag stays, with empty text). */
export function deleteFlowNote(accountId: number, purchaseKey: string, dbHandle: Database = db): void {
  const at = keyTarget(purchaseKey, false, dbHandle);
  if (!at) return;
  const params = [...targetParams(at), accountId] as const;
  dbHandle.prepare(`DELETE FROM flow_notes WHERE ${TARGET_WHERE} AND account_id = ? AND declines_auto_category = 0`).run(...params);
  dbHandle
    .prepare(`UPDATE flow_notes SET notes = '', updated_at = datetime('now') WHERE ${TARGET_WHERE} AND account_id = ? AND notes <> ''`)
    .run(...params);
}

/** Whether the user declined automatic categories on the purchase a key names under `accountId`. */
export function flowDeclinesAutoCategory(accountId: number, purchaseKey: string, dbHandle: Database = db): boolean {
  const at = keyTarget(purchaseKey, false, dbHandle);
  if (!at) return false;
  const row = dbHandle
    .prepare(`SELECT declines_auto_category AS d FROM flow_notes WHERE ${TARGET_WHERE} AND account_id = ?`)
    .get(...targetParams(at), accountId) as { d: number } | undefined;
  return row?.d === 1;
}

/**
 * Sets or clears the declined-category flag of the purchase a key names (setting needs the key to
 * name a row); a row left with no text and no flag is deleted.
 */
export function setFlowDeclinesAutoCategory(accountId: number, purchaseKey: string, declines: boolean, dbHandle: Database = db): void {
  if (declines) {
    const at = keyTarget(purchaseKey, true, dbHandle);
    dbHandle
      .prepare(
        `INSERT INTO flow_notes (flow_id, portion, piece_seq, account_id, notes, declines_auto_category, updated_at)
         VALUES (?, ?, ?, ?, '', 1, datetime('now'))
         ON CONFLICT(flow_id, portion, piece_seq) DO UPDATE SET
           account_id = excluded.account_id,
           declines_auto_category = 1,
           updated_at = excluded.updated_at
         WHERE flow_notes.declines_auto_category = 0 OR flow_notes.account_id IS NOT excluded.account_id`
      )
      .run(...targetParams(at), accountId);
    return;
  }
  const at = keyTarget(purchaseKey, false, dbHandle);
  if (!at) return;
  const params = [...targetParams(at), accountId] as const;
  dbHandle.prepare(`DELETE FROM flow_notes WHERE ${TARGET_WHERE} AND account_id = ? AND declines_auto_category = 1 AND notes = ''`).run(...params);
  dbHandle
    .prepare(`UPDATE flow_notes SET declines_auto_category = 0, updated_at = datetime('now') WHERE ${TARGET_WHERE} AND account_id = ? AND declines_auto_category = 1`)
    .run(...params);
}
