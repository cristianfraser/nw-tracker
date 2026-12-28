/**
 * A cartola month imported as a plan applied (`checkingCartolaPlan.ts`): the import's gates and
 * month record run as they always have (the saldo identity, the saldo chain, «parsed N but wrote
 * none», the `checking_cartola_imports` row), and the rows follow the plan — a row the app already
 * has is restated by the cartola, never deleted and written again:
 *
 *  - `keep`: a cartola row on file stays as it is (restated by its movement when the month is
 *    imported again, `replace_month`); a daily-listing row is restated as the movement's cartola row
 *    in place (`restateMovementFromCartola`), keeping its id, flow, stamp and a receipt-corrected day;
 *  - `confirm`: the transfer leg or mail-written row is claimed and confirmed;
 *  - `insert`: the cartola row is written (`insertBankPesoMovement`, which takes a retired flow of its
 *    document back; several retired flows for one document are left alone and reported);
 *  - `fold`: the row folds into the kept row (`foldMovementInto`); before the folds, the notes the
 *    rows hold apart are joined onto the one that stays and a category or big group only one keeps
 *    is named (`joinFoldedFlowAssignments`, as the card lines do), returned as `fold_conflicts`;
 *  - `remove`: a daily row a transfer leg or a mail row already represents (its flow folds into
 *    that row's first, `foldListedRowIntoConfirmed`; a fold the two flows cannot make is reported),
 *    or a cartola row of a replaced month the new cartola no longer lists; a row a tax settlement or
 *    payslip names is left as it is instead (`left_alone`, reported).
 *
 * Several daily rows of one movement fold into the earliest seen. The caller (`importCartolaList`)
 * applies a plan only to a month written for the first time or replaced; a restate or record that
 * already states the cartola writes nothing.
 */
import type { Database } from "better-sqlite3";
import { db } from "./db.js";
import { checkingCartolaPurchaseKeyOf, movementNote, type ParsedCheckingCartola } from "./checkingCartolaParse.js";
import { assertCartolaMonthWrote, recordCartolaMonthImport } from "./checkingCartolaMonthRecord.js";
import { assertCheckingCartolaSaldoIdentity, validateCartolaSaldoChain } from "./checkingCartolaSaldoValidation.js";
import { checkingMovementFlowKind } from "./checkingBankCharges.js";
import { applyMailTransferVerdicts } from "./brokerMailTransfers.js";
import { claimTransferLegForBankRow, recordTransferLegCounterpart } from "./checkingTransferLegReconcile.js";
import { confirmSyntheticRetiroForTransferLeg } from "./fintualSyntheticRetiros.js";
import { movementArrivesAs } from "./flows/flowFirstSeen.js";
import { confirmSyntheticCcPaymentForTransferLeg } from "./santanderSyntheticCcPayments.js";
import { confirmTransferNoticeMovement, confirmTransferNoticeMovementForTransferLeg } from "./transferNoticeMovements.js";
import { deleteMovements, insertBankPesoMovement } from "./movementWrites.js";
import { cartolaListingFacts } from "./movementListingFacts.js";
import { foldListedRowIntoConfirmed, foldMovementInto, restateMovementFromCartola, type ListedRowFold } from "./checkingCartolaRestate.js";
import type { RetiredMovementAdoption } from "./flows/flowAdoption.js";
import type { CheckingCartolaPlan } from "./checkingCartolaPlan.js";
import { joinFoldedFlowAssignments } from "./cards/foldedCardLines.js";
import { rowFlowId } from "./flows/flowAdoption.js";

/** A fold whose rows held different assignments: the notes joined on the row that stays, what only it keeps. */
export type CheckingRowFoldConflict = {
  /** The row that stays. */
  row_id: number;
  folded: number[];
  notes_joined: string | null;
  dropped: { what: "category" | "big_group"; value: string; kept: string }[];
};

export function checkingFoldConflictReport(c: CheckingRowFoldConflict): string {
  const parts = [
    ...(c.notes_joined != null ? [`notes joined («${c.notes_joined.replace(/\n/g, " / ")}»)`] : []),
    ...c.dropped.map((d) => `${d.what.replace(/_/g, " ")} ${d.value} dropped (kept ${d.kept})`),
  ];
  return `row(s) ${c.folded.join(", ")} folded into row ${c.row_id} with different assignments: ${parts.join("; ")}`;
}

export type CheckingCartolaPlanApplyResult = {
  /** Rows the cartola restated (a daily row becoming its cartola row, a replaced month's row). */
  restated: number[];
  inserted: number[];
  folded: number[];
  removed: number[];
  /** Transfer legs and mail rows the cartola confirmed. */
  confirmed: number[];
  /** Written rows that took a retired flow back, or found several (left alone). */
  flow_adoptions: NonNullable<RetiredMovementAdoption>[];
  /** Daily rows removed for a transfer leg or a mail row: folded into it, or refused (their flow went with them). */
  listed_row_folds: ListedRowFold[];
  /** Rows the plan left as they are because a record names them (`CheckingCartolaPlan.left_alone`). */
  left_alone: CheckingCartolaPlan["left_alone"];
  /** Folds whose rows held different assignments (notes joined, a category or big group dropped). */
  fold_conflicts: CheckingRowFoldConflict[];
};

/** Applies `plan` (planned for `cartola` on `accountId`, see the module doc), in one transaction. */
export function applyCheckingCartolaPlan(
  accountId: number,
  cartola: ParsedCheckingCartola,
  plan: CheckingCartolaPlan,
  dbHandle: Database = db,
  /**
   * `afterWrite`: runs inside the transaction once the rows are written and the month recorded (the
   * import's ledger guard, `checkingCartolaLedgerGuard.ts`); a throw rolls the cartola back.
   */
  opts?: { replaceMonth?: boolean; afterWrite?: () => void }
): CheckingCartolaPlanApplyResult {
  assertCheckingCartolaSaldoIdentity(cartola);
  const chainErr = validateCartolaSaldoChain(accountId, cartola, dbHandle);
  if (chainErr) throw new Error(`Cartola ${cartola.period_month} (${cartola.source_file}): ${chainErr}`);
  const out: CheckingCartolaPlanApplyResult = { restated: [], inserted: [], folded: [], removed: [], confirmed: [], flow_adoptions: [], listed_row_folds: [], left_alone: plan.left_alone, fold_conflicts: [] };
  const kindOf = dbHandle.prepare(`SELECT source_kind FROM flow_evidence WHERE source_table = 'movements' AND source_row_id = ?`);
  dbHandle.transaction(() => {
    let wrote = 0;
    const known = applyMailTransferVerdicts(accountId, plan.mail_transfers, dbHandle);
    // Folds first: a cartola row on file that folds into an earlier-seen daily row goes before that
    // row takes its note. What the rows hold apart is joined (notes) or named (the rest) first.
    const byInto = new Map<number, number[]>();
    for (const f of plan.fold) byInto.set(f.into_row_id, [...(byInto.get(f.into_row_id) ?? []), f.row_id]);
    for (const [into, froms] of byInto) {
      const joined = joinFoldedFlowAssignments([into, ...froms].map((id) => rowFlowId("movements", id, dbHandle)));
      if (joined) out.fold_conflicts.push({ row_id: into, folded: froms, ...joined });
    }
    for (const f of plan.fold) {
      const listed = cartola.movements[f.movement]!;
      const key = checkingCartolaPurchaseKeyOf(accountId, {
        periodMonth: cartola.period_month,
        occurredOn: listed.occurred_on,
        amountClp: listed.amount_clp,
        cartolaIndex: f.movement,
      });
      foldMovementInto(f.row_id, f.into_row_id, accountId, dbHandle, key);
      out.folded.push(f.row_id);
    }
    cartola.movements.forEach((mv, index) => {
      const note = movementNote(cartola.period_month, mv.branch, mv.description, mv.document_no, {
        occurredOn: mv.occurred_on,
        amountMinor: mv.amount_clp,
        cartolaIndex: index,
      });
      const listed = cartolaListingFacts(cartola.period_month, mv, index);
      const flowKind = checkingMovementFlowKind(mv.description, mv.amount_clp);
      const keep = plan.keep.find((k) => k.movement === index);
      if (keep) {
        const kind = (kindOf.get(keep.row_id) as { source_kind: string } | undefined)?.source_kind;
        if (kind == null) throw new Error(`keep-rows apply: movement ${index} keeps row ${keep.row_id}, which is gone`);
        if (kind === "daily_listing" || (kind === "cartola" && opts?.replaceMonth)) {
          if (restateMovementFromCartola({ movementId: keep.row_id, accountId, note, amount: mv.amount_clp, flowKind, listed, cartolaIndex: index }, dbHandle)) {
            out.restated.push(keep.row_id);
          }
          wrote += 1;
        } else if (kind !== "cartola") {
          throw new Error(`keep-rows apply: movement ${index} keeps row ${keep.row_id}, a ${kind ?? "kind-less"} row`);
        }
        return;
      }
      const confirm = plan.confirm.find((c) => c.movement === index);
      if (confirm?.why === "transfer_leg") {
        claimTransferLegForBankRow(confirm.row_id, accountId, mv.occurred_on, { documentKey: note, listed }, dbHandle);
        recordTransferLegCounterpart(confirm.row_id, accountId, mv.description, dbHandle);
        confirmSyntheticRetiroForTransferLeg(confirm.row_id, mv.occurred_on, "cartola", dbHandle);
        confirmSyntheticCcPaymentForTransferLeg(confirm.row_id, mv.occurred_on, "cartola", dbHandle);
        confirmTransferNoticeMovementForTransferLeg(confirm.row_id, mv.occurred_on, "cartola", mv.description, dbHandle);
        out.confirmed.push(confirm.row_id);
        wrote += 1;
        return;
      }
      if (confirm?.why === "mail_notice") {
        confirmTransferNoticeMovement(confirm.row_id, accountId, mv.occurred_on, "cartola", mv.description, dbHandle);
        restateMovementFromCartola({ movementId: confirm.row_id, accountId, note, amount: mv.amount_clp, flowKind, listed, cartolaIndex: index }, dbHandle);
        out.confirmed.push(confirm.row_id);
        wrote += 1;
        return;
      }
      if (!plan.insert.some((i) => i.movement === index)) throw new Error(`keep-rows apply: movement ${index} is in no outcome`);
      const id = insertBankPesoMovement({ accountId, amount: mv.amount_clp, occurredOn: mv.occurred_on, note, flowKind, listed }, dbHandle, out.flow_adoptions);
      movementArrivesAs(id, known.get(index), dbHandle);
      out.inserted.push(id);
      wrote += 1;
    });
    // Removed last (a written row never takes a removed row's id).
    for (const r of plan.remove) {
      if (r.why !== "replaced_cartola_row") {
        const kept = plan.confirm.find((c) => c.movement === r.movement);
        if (!kept) throw new Error(`keep-rows apply: daily row ${r.row_id} is removed for movement ${r.movement}, which confirms no row`);
        out.listed_row_folds.push(foldListedRowIntoConfirmed(r.row_id, kept.row_id, accountId, dbHandle));
      }
      deleteMovements([r.row_id], dbHandle);
      out.removed.push(r.row_id);
    }
    assertCartolaMonthWrote(accountId, cartola, wrote, dbHandle);
    recordCartolaMonthImport(accountId, cartola, dbHandle);
    opts?.afterWrite?.();
  })();
  return out;
}
