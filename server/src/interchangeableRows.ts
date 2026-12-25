/** What is on file about a row that a conversion would move or lose: such a row waits for a person. */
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

