/**
 * The transfers made from a mirror pair, listed for the panel, and the undo of the ones a person confirmed.
 *
 * Undoing a confirmed pair says the two rows are not one move: the pair is refused, so no import makes it again, and
 * a deposit link a person had made between them goes with it, or it would keep the credit explained and out of every
 * other pair. (An automatic pair's undo keeps that link: it takes back the app's step, not the person's.)
 *
 * The restored credit has no income override, whatever it had before the pair, so it counts as income until it is
 * paired or classified. `pairWith` pairs the withdrawal with another credit in the same write.
 */
import type { ConfirmedMirrorPair, MergedMirrorPair } from "nw-tracker-contracts/dto/mirrors";
import { accountKindSlugForAccountId } from "./accountBucket.js";
import { db } from "./db.js";
import { movementFlowId } from "./flows/flowIdentity.js";
import { InputError } from "./inputError.js";
import { recordsLost } from "./interchangeableRows.js";
import { mergedMirrorLegs, type MergedMirrorLegs } from "./mergedMirrorLegs.js";
import { convertMirrorPairs, rejectMirrorPairs, undoMirrorConversion, type MirrorPairRef } from "./movementMirrorConvert.js";
import { closeness, loadPairingContext, mirrorLegIsMonthPrecision, pairingWindow, toLegDto } from "./movementMirrorPairs.js";
import { movementWrite } from "./movementWrites.js";
import { compareSameDay } from "./sameDayOrder.js";

const newestFirst = (a: MergedMirrorLegs, b: MergedMirrorLegs) => b.kept_out_day.localeCompare(a.kept_out_day) || compareSameDay(a.transfer, b.transfer);

function mergedPair(m: MergedMirrorLegs, kindSlugFor: (accountId: number) => string | null): MergedMirrorPair {
  return {
    transfer_movement_id: m.transfer,
    created_at: m.created_at,
    out: toLegDto({ ...m.out, occurred_on: m.kept_out_day }, kindSlugFor(m.out.account_id)),
    in: toLegDto({ ...m.in, occurred_on: m.kept_in_day }, kindSlugFor(m.in.account_id)),
  };
}

/** The transfers `automaticMirrorSettle.ts` made, newest first. */
export function listAutomaticMirrorPairs(): MergedMirrorPair[] {
  return mergedMirrorLegs(accountKindSlugForAccountId, "automatic")
    .sort(newestFirst)
    .map((m) => mergedPair(m, accountKindSlugForAccountId));
}

/** The transfers a person confirmed, newest first, each with the other credits its withdrawal could be paired with, nearest first. */
export function listConfirmedMirrorPairs(): ConfirmedMirrorPair[] {
  const ctx = loadPairingContext();
  return mergedMirrorLegs(ctx.kindSlugFor, "confirmed")
    .sort(newestFirst)
    .map((m) => {
      const out = { ...m.out, occurred_on: m.kept_out_day };
      const byMonth = (accountId: number) => mirrorLegIsMonthPrecision(ctx.kindSlugFor(accountId));
      const others = ctx.ins
        .filter((i) => pairingWindow(ctx, out, i) != null)
        .map((i) => ({ i, days: closeness(out, i, byMonth(out.account_id) || byMonth(i.account_id)) }))
        .sort((a, b) => a.days - b.days || a.i.occurred_on.localeCompare(b.i.occurred_on) || compareSameDay(a.i.id, b.i.id));
      return { ...mergedPair(m, ctx.kindSlugFor), other_inflows: others.map(({ i }) => toLegDto(i, ctx.kindSlugFor(i.account_id))) };
    });
}

/**
 * Gives a confirmed transfer its two rows back and refuses the pair; with `pairWith`, pairs the withdrawal with that
 * credit, which the panel must offer it, or nothing is written.
 */
export function undoConfirmedMirrorPair(transferMovementId: number, pairWith: number | null): MirrorPairRef & { transfer_movement_id: number | null } {
  const row = db.prepare(`SELECT automatic, in_movement_id FROM movement_mirror_merges WHERE transfer_movement_id = ?`).get(transferMovementId) as
    | { automatic: number; in_movement_id: number | null }
    | undefined;
  if (row?.automatic !== 0 || row.in_movement_id == null) throw new InputError(`movement ${transferMovementId} is no transfer a person made from two movements`, 409);
  const named = recordsLost(transferMovementId);
  if (named.length > 0) throw new InputError(`movement ${transferMovementId} is named by ${named.join(", ")}: its pair cannot be undone`, 409);
  return db.transaction(() =>
    movementWrite(() => {
      const legs = undoMirrorConversion(transferMovementId);
      const pair = { out_movement_id: legs.restored_out_id, in_movement_id: legs.restored_in_id };
      db.prepare(`DELETE FROM flow_links WHERE kind = 'funded_deposit' AND flow_id = ? AND counterpart_flow_id = ?`).run(
        movementFlowId(pair.out_movement_id),
        movementFlowId(pair.in_movement_id)
      );
      rejectMirrorPairs([pair]);
      if (pairWith == null) return { ...pair, transfer_movement_id: null };
      const { converted } = convertMirrorPairs([{ out_movement_id: pair.out_movement_id, in_movement_id: pairWith }]);
      const [made] = converted;
      if (made == null) throw new Error(`movement ${pair.out_movement_id} was not paired with ${pairWith}`);
      return { out_movement_id: pair.out_movement_id, in_movement_id: pairWith, transfer_movement_id: made.transfer_movement_id };
    })
  )();
}
