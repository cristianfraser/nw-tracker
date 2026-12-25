/**
 * Moves between two of the owner's accounts at one bank that become one transfer by themselves, after every
 * import of a bank document: the pairs the bank prints as the client's own traspaso on both sides under one
 * day, one of each (`ownTraspasoEvidence.ts`). Every other candidate waits for a person in the mirrors
 * panel, a high-confidence one included: amount and day alone paired rows that a person then refused.
 *
 * A pair also waits until a bank document settles its day on both accounts, so a second equal traspaso
 * still to arrive is never guessed away and the result does not depend on which document came first. One that
 * a person refused is not made again, and one whose rows hold an assignment (a category, a note, a link, an
 * income mark) or are named by another record waits.
 *
 * The conversion is marked (`movement_mirror_merges.automatic`); undoing it in the panel leaves the pair refused.
 */
import type { AutomaticMirrorPair } from "nw-tracker-contracts/dto/mirrors";
import { accountKindSlugForAccountId } from "./accountBucket.js";
import { bankDocumentsSettleDay } from "./bankDataCoverage.js";
import { CHECKING_INTERNAL_TRANSFER_CC_EXPENSE_SLUG } from "./ccExpenseCategories.js";
import { db } from "./db.js";
import { movementFlowId } from "./flows/flowIdentity.js";
import { FLOW_HOLDING_TABLES } from "./flows/flowTriggerSpecs.js";
import { InputError } from "./inputError.js";
import { minorAmountSql } from "./moneySql.js";
import { bankPostedOn } from "./movementBankPostings.js";
import { convertMirrorPairs, rejectMirrorPairs, undoMirrorConversion, type ConvertedMirrorPair } from "./movementMirrorConvert.js";
import { listMirrorPairCandidates } from "./movementMirrorPairs.js";
import { movementRecordsNaming, movementWrite } from "./movementWrites.js";

/** Records naming the movement that a conversion or its undo would lose. A transfer mail's pairing is rebuilt on every settle. */
const recordsLost = (movementId: number): string[] => movementRecordsNaming(movementId).filter((t) => t !== "movement_transfer_notices");

const settled = (leg: { movement_id: number; account_id: number }): boolean =>
  bankDocumentsSettleDay(leg.account_id, bankPostedOn(leg.movement_id, leg.account_id));

/** Whether anything but the category «internal transfer», which the category rules write and the conversion agrees with, is filed on the row. */
const holdsAssignment = (movementId: number): boolean => {
  const flowId = movementFlowId(movementId);
  return [...FLOW_HOLDING_TABLES, "flow_links"].some((table) => {
    const other =
      table === "flow_categories" ? `AND category_id NOT IN (SELECT id FROM cc_expense_categories WHERE slug = '${CHECKING_INTERNAL_TRANSFER_CC_EXPENSE_SLUG}')` : "";
    return db.prepare(`SELECT 1 FROM ${table} WHERE flow_id = ? ${other}`).get(flowId) != null;
  });
};

/** Converts every pair the module doc describes; returns them. */
export function settleOwnTraspasos(): ConvertedMirrorPair[] {
  const pairs = listMirrorPairCandidates().filter(
    (c) =>
      c.own_traspaso &&
      c.blocked_reason == null &&
      [c.out, c.in].every((leg) => settled(leg) && !holdsAssignment(leg.movement_id) && recordsLost(leg.movement_id).length === 0)
  );
  if (pairs.length === 0) return [];
  const { converted } = movementWrite(() =>
    convertMirrorPairs(
      pairs.map((c) => ({ out_movement_id: c.out.movement_id, in_movement_id: c.in.movement_id })),
      { automatic: true }
    )
  );
  for (const c of converted) {
    console.log(`own traspaso of ${c.occurred_on}: movements ${c.out_movement_id} and ${c.in_movement_id} are transfer ${c.transfer_movement_id} now`);
  }
  return converted;
}

/** The transfers {@link settleOwnTraspasos} made, newest first, for the panel. */
export function listAutomaticMirrorPairs(): AutomaticMirrorPair[] {
  const rows = db
    .prepare(
      `SELECT g.transfer_movement_id, g.created_at, m.from_account_id, f.name AS from_name, m.to_account_id, t.name AS to_name,
              g.out_movement_id, g.out_occurred_on, ${minorAmountSql("g.out_amount_minor", "g.out_currency")} AS out_amount, g.out_currency, g.out_units_delta, g.out_note,
              g.in_movement_id, g.in_occurred_on, ${minorAmountSql("g.in_amount_minor", "g.in_currency")} AS in_amount, g.in_currency, g.in_units_delta, g.in_note
       FROM movement_mirror_merges g
       JOIN movements m ON m.id = g.transfer_movement_id
       JOIN accounts f ON f.id = m.from_account_id
       JOIN accounts t ON t.id = m.to_account_id
       WHERE g.automatic = 1 AND g.in_movement_id IS NOT NULL
       ORDER BY m.occurred_on DESC, g.transfer_movement_id DESC`
    )
    .all() as {
    transfer_movement_id: number;
    created_at: string;
    from_account_id: number;
    from_name: string;
    to_account_id: number;
    to_name: string;
    out_movement_id: number;
    out_occurred_on: string;
    out_amount: number;
    out_currency: string;
    out_units_delta: number | null;
    out_note: string | null;
    in_movement_id: number;
    in_occurred_on: string;
    in_amount: number;
    in_currency: string;
    in_units_delta: number | null;
    in_note: string | null;
  }[];
  return rows.map((r) => ({
    transfer_movement_id: r.transfer_movement_id,
    created_at: r.created_at,
    out: {
      movement_id: r.out_movement_id,
      account_id: r.from_account_id,
      account_name: r.from_name,
      kind_slug: accountKindSlugForAccountId(r.from_account_id),
      occurred_on: r.out_occurred_on,
      amount: r.out_amount,
      currency: r.out_currency,
      units_delta: r.out_units_delta,
      note: r.out_note,
    },
    in: {
      movement_id: r.in_movement_id,
      account_id: r.to_account_id,
      account_name: r.to_name,
      kind_slug: accountKindSlugForAccountId(r.to_account_id),
      occurred_on: r.in_occurred_on,
      amount: r.in_amount,
      currency: r.in_currency,
      units_delta: r.in_units_delta,
      note: r.in_note,
    },
  }));
}

/** Gives an automatic transfer its two rows back and refuses the pair, so no import makes it again. */
export function undoAutomaticMirrorPair(transferMovementId: number): { out_movement_id: number; in_movement_id: number } {
  const row = db.prepare(`SELECT automatic FROM movement_mirror_merges WHERE transfer_movement_id = ?`).get(transferMovementId) as { automatic: number } | undefined;
  if (row?.automatic !== 1) throw new InputError(`movement ${transferMovementId} is no transfer the app paired by itself`, 409);
  const named = recordsLost(transferMovementId);
  if (named.length > 0) throw new InputError(`movement ${transferMovementId} is named by ${named.join(", ")}: its pair cannot be undone`, 409);
  return db.transaction(() => {
    const legs = undoMirrorConversion(transferMovementId);
    const pair = { out_movement_id: legs.restored_out_id, in_movement_id: legs.restored_in_id };
    rejectMirrorPairs([pair]);
    return pair;
  })();
}
