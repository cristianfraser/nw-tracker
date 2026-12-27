/**
 * Whether equal rows of one account are the same but for their place in the statement. N of them against N
 * on another account can then be paired in statement order: every choice leaves the same ledger. Anything
 * that tells one from another, or that the choice would move (something filed on it, a link, a record
 * naming it, a refused pair), leaves them for a person.
 */
import { db } from "./db.js";
import { CHECKING_INTERNAL_TRANSFER_CC_EXPENSE_SLUG, FILED_BY_READING_SQL } from "./ccExpenseCategories.js";
import { isHomeCurrency } from "./displayUnits.js";
import { movementFlowId } from "./flows/flowIdentity.js";
import { FLOW_HOLDING_TABLES } from "./flows/flowTriggerSpecs.js";
import { listMovementBalanceCashAccountIds } from "./movementBalanceCashAccounts.js";
import { movementRecordsNaming } from "./movementWrites.js";

const IS_INTERNAL_TRANSFER_SQL = `category_id IN (SELECT id FROM cc_expense_categories WHERE slug = '${CHECKING_INTERNAL_TRANSFER_CC_EXPENSE_SLUG}')`;

/** A category that is no person's answer about the row. */
export const NO_ANSWER_CATEGORY_SQL = `(category_id IS NULL OR ${FILED_BY_READING_SQL} OR ${IS_INTERNAL_TRANSFER_SQL})`;

/** Whether anything but the category «internal transfer», which the category rules write and a conversion agrees with, is filed on the movement. */
export function holdsAssignment(movementId: number): boolean {
  const flowId = movementFlowId(movementId);
  const filed = [...FLOW_HOLDING_TABLES, "flow_links"].some((table) => {
    const other = table === "flow_categories" ? `AND category_id IS NOT NULL AND NOT ${IS_INTERNAL_TRANSFER_SQL}` : "";
    return db.prepare(`SELECT 1 FROM ${table} WHERE flow_id = ? ${other}`).get(flowId) != null;
  });
  return filed || db.prepare(`SELECT 1 FROM flow_links WHERE counterpart_flow_id = ?`).get(flowId) != null;
}

/**
 * {@link holdsAssignment}, less what reading the expenses files by itself: the category of a line whose pesos some deposit
 * has, and its link to it. Both are there or not by which document came first, and the next reading files them again.
 */
export function holdsAnswer(movementId: number): boolean {
  const flowId = movementFlowId(movementId);
  const byReading: Record<string, string> = { flow_categories: NO_ANSWER_CATEGORY_SQL, flow_links: "(kind = 'funded_deposit' AND link_source = 'auto')" };
  return (
    [...FLOW_HOLDING_TABLES, "flow_links"].some((t) => db.prepare(`SELECT 1 FROM ${t} WHERE flow_id = ? AND NOT ${byReading[t] ?? "0"}`).get(flowId) != null) ||
    db.prepare(`SELECT 1 FROM flow_links WHERE counterpart_flow_id = ? AND NOT ${byReading.flow_links}`).get(flowId) != null
  );
}

/** Whether the account is a peso checking account, one with no cartola included: no broker's mail is about it. */
const isPesoChecking = (accountId: number): boolean => listMovementBalanceCashAccountIds().includes(accountId);

/**
 * The account whose row a broker's mail time (`movement_event_times`) is about, of the two sides of a peso transfer:
 * the one that is no checking account. Null when that does not single one out.
 */
export function brokerMailSide(fromAccountId: number, toAccountId: number): number | null {
  if (isPesoChecking(fromAccountId) === isPesoChecking(toAccountId)) return null;
  return isPesoChecking(fromAccountId) ? toAccountId : fromAccountId;
}

/** Whether the movement's broker mail time goes with it into a transfer with a checking account and back. */
function mailTimeFollows(movementId: number): boolean {
  const m = db.prepare(`SELECT account_id, from_account_id, to_account_id, currency FROM movements WHERE id = ?`).get(movementId) as {
    account_id: number | null;
    from_account_id: number | null;
    to_account_id: number | null;
    currency: string;
  };
  if (!isHomeCurrency(m.currency)) return false;
  if (m.account_id != null) return !isPesoChecking(m.account_id);
  return m.from_account_id != null && m.to_account_id != null && brokerMailSide(m.from_account_id, m.to_account_id) != null;
}

/**
 * Records a conversion or its undo would lose with the row. A mail's pairing, the record of a row written from one,
 * the deposit it is a part of and the time of the broker's mail that booked it follow it (`movementMirrorConvert.ts`).
 */
export function recordsLost(movementId: number): string[] {
  const mailFollows = mailTimeFollows(movementId);
  const follows = new Set(["movement_transfer_notices", "transfer_notice_movements", "term_deposit_movements", "term_deposit_differences", ...(mailFollows ? ["movement_event_times"] : [])]);
  const records = movementRecordsNaming(movementId).filter((t) => !follows.has(t));
  // The claim of a broker's deposit mail goes with its time: without it the mail would book the deposit again.
  if (!mailFollows && db.prepare(`SELECT 1 FROM broker_deposit_mail_claims WHERE movement_id = ?`).get(movementId) != null) records.push("broker_deposit_mail_claims");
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
