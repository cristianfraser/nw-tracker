/**
 * «Único» categories on the flow (migration 289, docs/untangle-flow-identity.md): a row sits on a
 * flow, portion and piece with the account it was written under; `category_id` null is «Único» with
 * no category (it blocks the merchant rules). Readers still ask by (account, key); this module is
 * the one place that reads and writes the table under that shape.
 */
import type { Database } from "better-sqlite3";
import { db } from "../db.js";
import { keyedRowsSql, keyTarget, TARGET_WHERE, targetParams } from "./flowKeyedAssignments.js";

/** Who filed a category (`flow_categories.set_by`): a person, or the app by itself. A person's is never written over by the app. */
export type CategorySetBy = "automatic" | "person";

/** The rows as `cc_expense_unique_purchases` held them: `purchase_key`, `account_id`, `category_id`, and who filed them. */
export const FLOW_CATEGORIES_SQL = keyedRowsSql("flow_categories", ["account_id", "category_id", "set_by"]);

/** The «Único» row of the purchase a key names under `accountId` (undefined when none). */
export function getFlowCategory(
  accountId: number,
  purchaseKey: string,
  dbHandle: Database = db
): { category_id: number | null; set_by: CategorySetBy } | undefined {
  const at = keyTarget(purchaseKey, false, dbHandle);
  if (!at) return undefined;
  return dbHandle
    .prepare(`SELECT category_id, set_by FROM flow_categories WHERE ${TARGET_WHERE} AND account_id = ?`)
    .get(...targetParams(at), accountId) as { category_id: number | null; set_by: CategorySetBy } | undefined;
}

/**
 * Writes the «Único» row of the purchase a key names (the key must name a row). On a row already
 * there: `replace` sets the category, `keep` leaves it, `coalesce` sets it only when the new one is
 * not null; an automatic one leaves a person's category as it is (`coalesce` fills a cleared one). A carry passes on the `setBy` of what it carries.
 * Returns whether a row was inserted or changed.
 */
export function putFlowCategory(
  accountId: number,
  purchaseKey: string,
  categoryId: number | null,
  onExisting: "replace" | "keep" | "coalesce",
  setBy: CategorySetBy,
  dbHandle: Database = db
): boolean {
  const at = keyTarget(purchaseKey, true, dbHandle);
  const mayWrite = `WHERE excluded.set_by = 'person' OR flow_categories.set_by = 'automatic'`;
  const set = {
    replace: `DO UPDATE SET account_id = excluded.account_id, category_id = excluded.category_id, set_by = excluded.set_by ${mayWrite}`,
    keep: `DO NOTHING`,
    coalesce: `DO UPDATE SET account_id = excluded.account_id, category_id = COALESCE(excluded.category_id, flow_categories.category_id),
      set_by = CASE WHEN excluded.category_id IS NULL THEN flow_categories.set_by ELSE excluded.set_by END ${mayWrite} OR flow_categories.category_id IS NULL`,
  }[onExisting];
  return (
    dbHandle
      .prepare(
        `INSERT INTO flow_categories (flow_id, portion, piece_seq, account_id, category_id, set_by) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(flow_id, portion, piece_seq) ${set}`
      )
      .run(...targetParams(at), accountId, categoryId, setBy).changes > 0
  );
}

/** Deletes the «Único» row of the purchase a key names under `accountId`; returns whether one went. */
export function deleteFlowCategory(accountId: number, purchaseKey: string, dbHandle: Database = db): boolean {
  const at = keyTarget(purchaseKey, false, dbHandle);
  if (!at) return false;
  return (
    dbHandle.prepare(`DELETE FROM flow_categories WHERE ${TARGET_WHERE} AND account_id = ?`).run(...targetParams(at), accountId)
      .changes > 0
  );
}
