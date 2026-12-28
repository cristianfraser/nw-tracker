/**
 * Converts a confirmed mirror pair (movementMirrorPairs.ts) into one transfer row and back.
 *
 * The transfer takes the outflow leg's date (causal order: source before destination) — except
 * when the outflow leg is month-precision (cuenta de ahorro: conventional month-end dates); then
 * it takes the inflow (real-day cartola) leg's date so the checking timeline and its re-import
 * dedupe stay intact. It carries the cuota leg's `units_delta` when one leg moves cuotas (cuota
 * readers add transferLegUnitsThroughDate on top of the account_id ledger, so balances stay exact).
 * Of a term deposit's renewal, one leg is only a part of its row: that part is taken off first (`termDepositDifferences.ts`).
 * Both legs are deleted; their exact content (ids, dates, amounts, units, notes) is preserved in
 * `movement_mirror_merges` (keyed by the transfer movement, ON DELETE CASCADE) so the conversion
 * is fully undoable. The transfer's note is a human summary only.
 *
 * A pair in another currency than pesos (two `withdrawal` / `deposit` rows on cash ledgers held in
 * it) becomes a transfer in that currency. The merge row keeps each leg signed in its own currency
 * (`out_amount` + `out_currency`, `in_amount` + `in_currency`), and undo writes each back in it: a
 * peso leg signed, a leg in any other currency positive, each with the kind it had (`out_flow_kind`, `in_flow_kind`).
 *
 * Each deleted leg's date is kept as the transfer's bank posting on that leg's account
 * (`movement_bank_postings`): the cartola files the money under that day, so re-importing the
 * month finds the transfer by it, and the cartola month-end check reads it.
 *
 * The transfer is the legs' money, so it keeps their flow identity: the older arrival of the two,
 * the earliest stated event time and every assignment (`flows/mirrorLegFlows.ts`, which says what
 * a conflict between the legs refuses and how an undo splits the transfer's flow back).
 */
import { claimDebit } from "./flows/debitClaims.js";
import { minorAmountSql } from "./moneySql.js";
import { bankPostedOn, recordBankPosting, redateMovementKeepingBankDay } from "./movementBankPostings.js";
import { db } from "./db.js";
import { deleteMovements, insertMovement } from "./movementWrites.js";
import {
  listedFactsOfMovement,
  mirrorLegListingColumns,
  mirrorLegListingOf,
  restoreMirrorLegListing,
  type MirrorLegListing,
  bankLineOf,
} from "./movementListingFacts.js";
import { recordTransferLegCounterpart } from "./checkingTransferLegReconcile.js";
import { stateBankLineOfRows } from "./transferBankLine.js";
import { listMirrorPairCandidates, mirrorLegIsMonthPrecision, resolveMirrorPairRef } from "./movementMirrorPairs.js";
import { accountKindSlugForAccountId } from "./accountBucket.js";
import { type MovementAmountFields } from "./movementAmounts.js";
import { HOME_CURRENCY, toMinorIn } from "./displayUnits.js";
import type { RefusedMirrorPair } from "nw-tracker-contracts/dto/mirrors";
import { checkingMovementPurchaseKey } from "./expenseKeys.js";
import { cartolaRowPurchaseKey } from "./bankRowFacts.js";
import { movementFlowId } from "./flows/flowIdentity.js";
import { GENERATED_EVIDENCE, movementEvidenceKind, movementEvidenceOf, type MovementEvidence } from "./flows/movementEvidence.js";
import { brokerMailSide } from "./interchangeableRows.js";
import { differenceRows, giveDifferenceBack, recordDifference, takeDifferenceOff } from "./termDepositDifferences.js";
import { foldMirrorLegFlowsIntoTransfer, mirrorLegFlowsConflict, restoreMirrorLegFlows } from "./flows/mirrorLegFlows.js";

function mirrorMergeHumanNote(outYmd: string, inYmd: string): string {
  return `Traspaso espejo (retiro ${outYmd} → depósito ${inYmd})`;
}

export type MirrorPairRef = { out_movement_id: number; in_movement_id: number };

export class MirrorConvertStaleError extends Error {
  pair: MirrorPairRef;
  constructor(pair: MirrorPairRef, reason: string) {
    super(`mirror pair ${pair.out_movement_id}→${pair.in_movement_id}: ${reason}`);
    this.pair = pair;
  }
}

/**
 * Every requested pair was left alone because its legs' assignments conflict
 * (`mirrorLegFlowsConflict`): nothing to convert, a 409 naming the pairs and why.
 */
export class MirrorPairConflictError extends Error {
  refused: RefusedMirrorPair[];
  constructor(refused: RefusedMirrorPair[], details: string[]) {
    super(
      `mirror pairs not converted, their legs carry conflicting assignments: ` +
        refused.map((r, i) => `${r.out_movement_id}→${r.in_movement_id} (${details[i]})`).join("; ")
    );
    this.refused = refused;
  }
}

/** Why a pair converted by itself (`automatic_mirror_rules`). */
export type AutomaticMirrorRule = "own_traspaso" | "manual_link" | "named_counterpart" | "term_deposit";

export type ConvertedMirrorPair = {
  transfer_movement_id: number;
  out_movement_id: number;
  in_movement_id: number;
  from_account_id: number;
  to_account_id: number;
  occurred_on: string;
  /** Earliest date touched by the conversion (cache invalidation covers forward from here). */
  earliest_affected_on: string;
};

type LegRow = MovementAmountFields & {
  id: number;
  account_id: number;
  occurred_on: string;
  units_delta: number | null;
  note: string | null;
  flow_kind: string | null;
};

/**
 * A mirror leg's amount signed by its direction, in its own currency: a peso leg carries the sign
 * itself (with no flow_kind, or the one of its side on an account whose rows state it), a foreign one
 * states it positive under `withdrawal` / `deposit`.
 */
function signedMirrorLegAmount(leg: LegRow, side: "out" | "in"): number {
  if (leg.counter_currency != null) throw new Error(`mirror ${side} leg ${leg.id} is a conversion, not a single-leg row`);
  const expected = side === "out" ? "withdrawal" : "deposit";
  if (leg.currency === HOME_CURRENCY) {
    if (leg.flow_kind != null && leg.flow_kind !== expected) throw new Error(`mirror ${side} leg ${leg.id} carries flow_kind ${leg.flow_kind}`);
    if (side === "out" ? leg.amount >= 0 : leg.amount <= 0) throw new Error(`mirror ${side} leg ${leg.id} moves its account the other way`);
    return leg.amount;
  }
  if (leg.flow_kind !== expected) throw new Error(`mirror ${side} leg ${leg.id} (${leg.currency}) is ${leg.flow_kind}, not ${expected}`);
  return side === "out" ? -Math.abs(leg.amount) : Math.abs(leg.amount);
}

/**
 * Converts pairs in one transaction. Every requested pair must be a *current* candidate, or an
 * alternative an ambiguous candidate offers in place of its greedy pick (`resolveMirrorPairRef`) — a
 * stale UI, a double submit, or a leg consumed by another conversion throws MirrorConvertStaleError
 * and nothing is written. A pair whose legs carry conflicting assignments (`mirrorLegFlowsConflict`,
 * the candidate's `blocked_reason`) is left alone and listed in `refused`, and the others convert;
 * when every requested pair is refused, MirrorPairConflictError says which and why. `automatic` marks the
 * conversions no person asked for, with the rule that made them (`automaticMirrorSettle.ts`).
 */
export function convertMirrorPairs(pairs: MirrorPairRef[], opts: { automatic?: AutomaticMirrorRule } = {}): { converted: ConvertedMirrorPair[]; refused: RefusedMirrorPair[] } {
  const candidates = pairs.length === 0 ? [] : listMirrorPairCandidates();
  return convertPairs(pairs, (ref) => resolveMirrorPairRef(candidates, ref) != null, opts);
}

/**
 * Converts one pair a person answered on another page, whose caller checked that it was offered (`depositLineTies.ts`),
 * and dates the transfer `occurredOn`. Returns the transfer. Undone like any other confirmed pair.
 */
export function convertAnsweredPair(ref: MirrorPairRef, occurredOn: string): number {
  const made = convertPairs([ref], () => true, {}).converted[0];
  if (made == null) throw new Error(`mirror pair ${ref.out_movement_id}→${ref.in_movement_id}: neither converted nor refused`);
  const movementId = made.transfer_movement_id;
  redateMovementKeepingBankDay({ movementId, accountId: made.from_account_id, occurredOn, bankPostedOn: bankPostedOn(movementId, made.from_account_id) });
  return made.transfer_movement_id;
}

function convertPairs(pairs: MirrorPairRef[], offered: (ref: MirrorPairRef) => boolean, opts: { automatic?: AutomaticMirrorRule }): { converted: ConvertedMirrorPair[]; refused: RefusedMirrorPair[] } {
  if (pairs.length === 0) return { converted: [], refused: [] };
  const legStmt = db.prepare(
    `SELECT id, account_id, occurred_on, ${minorAmountSql("amount_minor", "currency")} AS amount, currency, ${minorAmountSql("counter_amount_minor", "counter_currency")} AS counter_amount, counter_currency, units_delta, note, flow_kind
     FROM movements WHERE id = ? AND account_id IS NOT NULL`
  );
  const insMirrorMerge = db.prepare(
    `INSERT INTO movement_mirror_merges (
       transfer_movement_id,
       out_movement_id, out_occurred_on, out_amount_minor, out_currency, out_units_delta, out_note, out_flow_kind,
       in_movement_id, in_occurred_on, in_amount_minor, in_currency, in_units_delta, in_note, in_flow_kind,
       ${mirrorLegListingColumns("out")},
       ${mirrorLegListingColumns("in")},
       out_source_kind, out_document_key, in_source_kind, in_document_key, out_note_generated, in_note_generated,
       automatic
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  // Income include/exclude overrides describe the single-leg row as an income candidate; once
  // converted to a transfer the row is internal by construction and the override is moot.
  // (No ON DELETE CASCADE on this FK, so it must go explicitly before the leg.)
  const delIncomeOverride = db.prepare(
    `DELETE FROM flow_income_overrides WHERE flow_id = (SELECT flow_id FROM movements WHERE id = ?)`
  );
  const insRule = db.prepare(`INSERT INTO automatic_mirror_rules (transfer_movement_id, rule) VALUES (?, ?)`);
  const keepManualLink = db.prepare(
    `INSERT INTO movement_mirror_merge_links (transfer_movement_id, portion, piece_seq, account_id, payment_clp, amortization_clp, created_at)
     SELECT ?, portion, piece_seq, account_id, payment_clp, amortization_clp, created_at FROM flow_links
     WHERE kind = 'funded_deposit' AND link_source = 'manual' AND flow_id = ? AND counterpart_flow_id = ?`
  );
  const delLegLink = db.prepare(
    `DELETE FROM flow_links WHERE kind = 'funded_deposit' AND ((flow_id = ? AND counterpart_flow_id = ?) OR (flow_id = ? AND counterpart_flow_id = ?))`
  );

  const run = db.transaction((requested: MirrorPairRef[]) => {
    const converted: ConvertedMirrorPair[] = [];
    const refused: RefusedMirrorPair[] = [];
    const refusedDetails: string[] = [];
    for (const ref of requested) {
      if (!offered(ref)) throw new MirrorConvertStaleError(ref, "not a current candidate or alternative");
      const legOf = (id: number): LegRow => {
        const leg = legStmt.get(id) as LegRow | undefined;
        if (!leg) throw new MirrorConvertStaleError(ref, "leg no longer exists");
        return leg;
      };
      let [out, inn] = [legOf(ref.out_movement_id), legOf(ref.in_movement_id)];
      // Only a renewal's difference is offered with other pesos: the row that holds it keeps the rest.
      let renewedRowId: number | null = null;
      if (Math.abs(out.amount) > Math.abs(inn.amount)) {
        renewedRowId = out.id;
        out = legOf(takeDifferenceOff(out.id, Math.abs(inn.amount)));
      } else if (Math.abs(inn.amount) > Math.abs(out.amount)) {
        renewedRowId = inn.id;
        inn = legOf(takeDifferenceOff(inn.id, Math.abs(out.amount)));
      }
      // Both legs are in one currency by construction — throw, don't guess.
      const outAmount = signedMirrorLegAmount(out, "out");
      const innAmount = signedMirrorLegAmount(inn, "in");
      if (out.currency !== inn.currency) throw new MirrorConvertStaleError(ref, `legs in ${out.currency} and ${inn.currency}`);
      const currency = out.currency;
      const outFlow = movementFlowId(out.id);
      const inFlow = movementFlowId(inn.id);
      const conflict = mirrorLegFlowsConflict([outFlow, inFlow]);
      if (conflict) {
        if (renewedRowId != null) giveDifferenceBack(renewedRowId, renewedRowId === ref.out_movement_id ? out.id : inn.id);
        refused.push({ ...ref, reason: conflict.code });
        refusedDetails.push(conflict.detail);
        continue;
      }

      const note = mirrorMergeHumanNote(out.occurred_on, inn.occurred_on);
      const unitsSource = out.units_delta ?? inn.units_delta;
      const transferUnits =
        unitsSource != null && Number.isFinite(unitsSource) && unitsSource !== 0
          ? Math.abs(unitsSource)
          : null;
      // Month-precision out leg (ahorro retiro dated a conventional month-end): the inflow is
      // the real-day leg — using it keeps the checking timeline/cartola dedupe intact.
      const outMonthPrecision = mirrorLegIsMonthPrecision(accountKindSlugForAccountId(out.account_id));
      const inMonthPrecision = mirrorLegIsMonthPrecision(accountKindSlugForAccountId(inn.account_id));
      const transferDate =
        outMonthPrecision && !inMonthPrecision ? inn.occurred_on : out.occurred_on;
      const transferId = insertMovement({
        fromAccountId: out.account_id,
        toAccountId: inn.account_id,
        amount: Math.abs(outAmount),
        currency,
        occurredOn: transferDate,
        note,
        unitsDelta: transferUnits,
        evidence: GENERATED_EVIDENCE,
      });
      stateBankLineOfRows(transferId, { from: bankLineOf(out.id, db), to: bankLineOf(inn.id, db) }, db);
      const [outEvidence, inEvidence] = [movementEvidenceOf(out.id, db), movementEvidenceOf(inn.id, db)];
      insMirrorMerge.run(
        transferId,
        out.id,
        out.occurred_on,
        toMinorIn(outAmount, out.currency),
        out.currency,
        out.units_delta,
        out.note,
        out.flow_kind,
        inn.id,
        inn.occurred_on,
        toMinorIn(innAmount, inn.currency),
        inn.currency,
        inn.units_delta,
        inn.note,
        inn.flow_kind,
        // The listing each deleted leg's evidence stated, for an undo (`restoreMirrorLegListing`).
        ...Object.values(mirrorLegListingOf(listedFactsOfMovement(out.id, db))),
        ...Object.values(mirrorLegListingOf(listedFactsOfMovement(inn.id, db))),
        outEvidence.kind,
        outEvidence.documentKey,
        inEvidence.kind,
        inEvidence.documentKey,
        outEvidence.generatedNote ? 1 : 0,
        inEvidence.generatedNote ? 1 : 0,
        opts.automatic != null ? 1 : 0
      );
      if (opts.automatic != null) insRule.run(transferId, opts.automatic);
      if (renewedRowId != null) recordDifference(transferId, renewedRowId);
      // Each deleted leg was its account's own listing of the money: its bank day (its own
      // posting row, else its date — a post-cutoff daily row is stored on an earlier day) stays
      // as the transfer's posting day there (a bank cartola files it under that day).
      recordBankPosting(transferId, out.account_id, bankPostedOn(out.id, out.account_id));
      recordBankPosting(transferId, inn.account_id, bankPostedOn(inn.id, inn.account_id));
      for (const leg of [inn, out]) {
        const listed = listedFactsOfMovement(leg.id, db);
        if (listed != null) recordTransferLegCounterpart(transferId, leg.account_id, listed.description);
      }
      delIncomeOverride.run(out.id);
      delIncomeOverride.run(inn.id);
      // A deposit link between the two legs is the pairing itself: the transfer replaces it. A person's is kept for an undo.
      keepManualLink.run(transferId, outFlow, inFlow);
      delLegLink.run(outFlow, inFlow, inFlow, outFlow);
      foldMirrorLegFlowsIntoTransfer(transferId, checkingMovementPurchaseKey(transferId), [out.id, inn.id]);
      // A foreign account's statement keeps its line, now the transfer's.
      for (const leg of [out.id, inn.id]) db.prepare(`UPDATE foreign_account_statement_rows SET movement_id = ? WHERE movement_id = ?`).run(transferId, leg);
      // The mail of a leg, the record of a leg written from one and the deposit a leg is a part of are the transfer's from now on.
      for (const leg of [out.id, inn.id]) {
        db.prepare(`UPDATE movement_transfer_notices SET movement_id = ? WHERE movement_id = ?`).run(transferId, leg);
        db.prepare(`UPDATE transfer_notice_movements SET movement_id = ? WHERE movement_id = ?`).run(transferId, leg);
        db.prepare(`UPDATE term_deposit_movements SET movement_id = ? WHERE movement_id = ?`).run(transferId, leg);
      }
      const brokerLeg = [out, inn].find((leg) => leg.account_id === brokerMailSide(out.account_id, inn.account_id));
      if (brokerLeg != null) carryBrokerMail(brokerLeg.id, transferId, null);
      deleteMovements([out.id, inn.id]);
      converted.push({
        transfer_movement_id: transferId,
        out_movement_id: ref.out_movement_id,
        in_movement_id: ref.in_movement_id,
        from_account_id: out.account_id,
        to_account_id: inn.account_id,
        occurred_on: transferDate,
        earliest_affected_on:
          out.occurred_on < inn.occurred_on ? out.occurred_on : inn.occurred_on,
      });
    }
    if (converted.length === 0 && refused.length > 0) throw new MirrorPairConflictError(refused, refusedDetails);
    return { converted, refused };
  });

  return run(pairs);
}

/**
 * A broker's mail stays known for the money it booked, on whichever row holds it now: its time
 * (`movement_event_times`) and a deposit's claim, which waits for no bank line any more. Given back by an
 * undo it waits again, from the row's own day (`waitsFrom`) until the next send of the mail states its days: with
 * none, the expenses would guess its line in between.
 */
function carryBrokerMail(from: number, to: number, waitsFrom: string | null): void {
  db.prepare(`UPDATE movement_event_times SET movement_id = ? WHERE movement_id = ?`).run(to, from);
  db.prepare(`UPDATE broker_deposit_mail_claims SET movement_id = ?, unlisted_mail_day = ?, unlisted_window_end = ? WHERE movement_id = ?`).run(to, waitsFrom, waitsFrom, from);
}

/**
 * A restored leg takes back the bank day its transfer kept for it: a stored posting row of the
 * transfer on the leg's account (written at conversion when the leg's bank day differed from the
 * transfer's date — a post-cutoff daily row is stored before the day the bank filed it). Without
 * a stored row there is nothing to carry (conversions before migration 199 recorded none). So does the line
 * it is on a foreign account's statement, its mail and the record of a row written from one.
 */
function carryLegRecords(transferMovementId: number, restoredId: number, accountId: number): void {
  const stored = db
    .prepare(`SELECT posted_on FROM movement_bank_postings WHERE movement_id = ? AND account_id = ?`)
    .get(transferMovementId, accountId) as { posted_on: string } | undefined;
  if (stored) recordBankPosting(restoredId, accountId, stored.posted_on);
  db.prepare(
    `UPDATE foreign_account_statement_rows SET movement_id = ?
     WHERE movement_id = ? AND statement_id IN (SELECT id FROM foreign_account_statements WHERE account_id = ?)`
  ).run(restoredId, transferMovementId, accountId);
  for (const table of ["movement_transfer_notices", "transfer_notice_movements"]) {
    db.prepare(`UPDATE ${table} SET movement_id = ? WHERE movement_id = ? AND account_id = ?`).run(restoredId, transferMovementId, accountId);
  }
}

/**
 * How a kept leg goes back on its account (the reverse of {@link signedMirrorLegAmount}): with the kind it
 * had, a peso leg signed, a leg in any other currency positive (its kind says the direction).
 */
function restoredLegAmount(signed: number, currency: string, flowKind: string | null): { amount: number; currency: string; flowKind: string | null } {
  if (currency === HOME_CURRENCY) return { amount: signed, currency, flowKind };
  if (flowKind == null) throw new Error(`a mirror leg in ${currency} was kept with no kind: its direction is lost`);
  return { amount: Math.abs(signed), currency, flowKind };
}

/** The listing facts a merge row kept for one of its legs. */
function keptListing(merge: Record<string, unknown>, side: "out" | "in"): MirrorLegListing {
  return {
    listed_on: merge[`${side}_listed_on`] as string | null,
    listed_description: merge[`${side}_listed_description`] as string | null,
    listed_document_no: merge[`${side}_listed_document_no`] as string | null,
    listed_period: merge[`${side}_listed_period`] as string | null,
    listed_branch: merge[`${side}_listed_branch`] as string | null,
    listed_position: merge[`${side}_listed_position`] as number | null,
  };
}

/** The document a merge row kept for one of its legs. */
function keptEvidence(merge: Record<string, unknown>, side: "out" | "in"): MovementEvidence {
  const kind = merge[`${side}_source_kind`] as string | null;
  if (kind == null) throw new Error(`mirror merge of transfer ${String(merge["transfer_movement_id"])}: its ${side} leg was kept with no document kind`);
  return { kind: movementEvidenceKind(kind), documentKey: merge[`${side}_document_key`] as string | null, ...(merge[`${side}_note_generated`] === 1 ? { generatedNote: true as const } : {}) };
}

/** The key a restored leg's line reads: its cartola identity, else its movement id. */
function restoredLegKey(movementId: number, accountId: number): () => string {
  return () => cartolaRowPurchaseKey(movementId, accountId) ?? checkingMovementPurchaseKey(movementId);
}

/**
 * Deletes a mirror-merge transfer and re-inserts the two original single-leg rows exactly as
 * they were (dates, amounts, units, notes, the listing facts a bank leg stated — new ids; the pesos of a renewal's
 * difference go back to the row they came off, which kept its id). Rejections/links that referenced the old
 * ids already cascaded at conversion time and do not come back. The restored legs take the
 * transfer's flow identity back (`restoreMirrorLegFlows`): its arrival and event time on both, its
 * assignments on the outflow leg except the category and note rows filed under the inflow leg's
 * account, which go to the inflow leg. Of a renewal's difference the checking leg takes all of it: the other leg goes back
 * into its row.
 */
export function undoMirrorConversion(transferMovementId: number): {
  restored_out_id: number;
  restored_in_id: number;
} {
  const row = db
    .prepare(
      `SELECT id, account_id, from_account_id, to_account_id
       FROM movements WHERE id = ?`
    )
    .get(transferMovementId) as
    | { id: number; account_id: number | null; from_account_id: number | null; to_account_id: number | null }
    | undefined;
  if (!row) throw new Error(`movement ${transferMovementId} not found`);
  if (row.account_id != null || row.from_account_id == null || row.to_account_id == null) {
    throw new Error(`movement ${transferMovementId} is not a transfer row`);
  }
  const merge = db
    .prepare(`SELECT *, ${minorAmountSql("out_amount_minor", "out_currency")} AS out_amount, ${minorAmountSql("in_amount_minor", "in_currency")} AS in_amount FROM movement_mirror_merges WHERE transfer_movement_id = ?`)
    .get(transferMovementId) as
    | {
        out_movement_id: number;
        out_occurred_on: string;
        out_amount: number;
        out_currency: string;
        out_units_delta: number | null;
        out_note: string | null;
        out_flow_kind: string | null;
        in_movement_id: number | null;
        in_occurred_on: string;
        in_amount: number;
        in_currency: string;
        in_units_delta: number | null;
        in_note: string | null;
        in_flow_kind: string | null;
        out_listed_on: string | null;
        out_listed_description: string | null;
        out_listed_document_no: string | null;
        out_listed_period: string | null;
        out_listed_branch: string | null;
        out_listed_position: number | null;
        in_listed_on: string | null;
        in_listed_description: string | null;
        in_listed_document_no: string | null;
        in_listed_period: string | null;
        in_listed_branch: string | null;
        in_listed_position: number | null;
      }
    | undefined;
  if (!merge) {
    throw new Error(`movement ${transferMovementId} is not a mirror-merge conversion`);
  }
  // CC-payment mirrors (ccPaymentMirrors.ts): the "in" side is statement evidence that was
  // never deleted — undo restores only the checking leg.
  if (merge.in_movement_id == null) {
    const restored = db.transaction(() => {
      const outId = insertMovement({
        accountId: row.from_account_id!,
        ...restoredLegAmount(merge.out_amount, merge.out_currency, merge.out_flow_kind),
        occurredOn: merge.out_occurred_on,
        unitsDelta: merge.out_units_delta,
        note: merge.out_note,
        evidence: keptEvidence(merge, "out"),
      });
      // The restored leg takes back its bank day (the transfer's posting on that account) and its listing.
      carryLegRecords(transferMovementId, outId, row.from_account_id!);
      restoreMirrorLegListing(outId, keptListing(merge, "out"), db);
      const flows = restoreMirrorLegFlows(
        transferMovementId,
        { movementId: outId, accountId: row.from_account_id!, key: restoredLegKey(outId, row.from_account_id!) },
        null
      );
      deleteMovements([transferMovementId]);
      flows.finish();
      return { restored_out_id: outId, restored_in_id: outId };
    })();
    return restored;
  }
  const fromId = row.from_account_id;
  const toId = row.to_account_id;
  const renewedRowId = differenceRows().get(transferMovementId);
  const renewedAccountId =
    renewedRowId == null ? null : (db.prepare(`SELECT account_id FROM movements WHERE id = ?`).pluck().get(renewedRowId) as number);

  const run = db.transaction(() => {
    const outId = insertMovement({
      accountId: fromId,
      ...restoredLegAmount(merge.out_amount, merge.out_currency, merge.out_flow_kind),
      occurredOn: merge.out_occurred_on,
      unitsDelta: merge.out_units_delta,
      note: merge.out_note,
      evidence: keptEvidence(merge, "out"),
    });
    const inId = insertMovement({
      accountId: toId,
      ...restoredLegAmount(merge.in_amount, merge.in_currency, merge.in_flow_kind),
      occurredOn: merge.in_occurred_on,
      unitsDelta: merge.in_units_delta,
      note: merge.in_note,
      evidence: keptEvidence(merge, "in"),
    });
    // Each restored leg takes back its bank day (the transfer's posting on its account; a
    // post-cutoff daily row is stored before the day the bank filed it).
    carryLegRecords(transferMovementId, outId, fromId);
    carryLegRecords(transferMovementId, inId, toId);
    // A deposit's principal is the money coming into its account, its payout the money leaving it.
    db.prepare(`UPDATE term_deposit_movements SET movement_id = CASE part WHEN 'principal' THEN ? ELSE ? END WHERE movement_id = ?`).run(inId, outId, transferMovementId);
    const brokerSide = brokerMailSide(fromId, toId);
    if (brokerSide != null) carryBrokerMail(transferMovementId, brokerSide === fromId ? outId : inId, brokerSide === fromId ? merge.out_occurred_on : merge.in_occurred_on);
    restoreMirrorLegListing(outId, keptListing(merge, "out"), db);
    restoreMirrorLegListing(inId, keptListing(merge, "in"), db);
    const outLeg = { movementId: outId, accountId: fromId, key: restoredLegKey(outId, fromId) };
    const inLeg = { movementId: inId, accountId: toId, key: restoredLegKey(inId, toId) };
    const [taker, rest] = renewedAccountId === fromId ? [inLeg, outLeg] : [outLeg, inLeg];
    const flows = restoreMirrorLegFlows(transferMovementId, taker, rest);
    // The link a person had made between the legs, on their flows again.
    const [outFlow, inFlow] = [movementFlowId(outId), movementFlowId(inId)];
    const links = db.prepare(`SELECT portion, piece_seq, payment_clp FROM movement_mirror_merge_links WHERE transfer_movement_id = ?`).all(transferMovementId) as
      { portion: string; piece_seq: number; payment_clp: number }[];
    for (const l of links) claimDebit({ flowId: outFlow, portion: l.portion, pieceSeq: l.piece_seq, counterpartFlowId: inFlow, paymentClp: l.payment_clp, source: "manual" });
    db.prepare(
      `INSERT INTO flow_links (flow_id, portion, piece_seq, kind, counterpart_flow_id, account_id, payment_clp, amortization_clp, link_source, created_at)
       SELECT ?, portion, piece_seq, 'funded_deposit', ?, account_id, payment_clp, amortization_clp, 'manual', created_at
       FROM movement_mirror_merge_links WHERE transfer_movement_id = ?`
    ).run(outFlow, inFlow, transferMovementId);
    deleteMovements([transferMovementId]);
    flows.finish();
    if (renewedRowId == null) return { restored_out_id: outId, restored_in_id: inId };
    giveDifferenceBack(renewedRowId, renewedAccountId === fromId ? outId : inId);
    return renewedAccountId === fromId ? { restored_out_id: renewedRowId, restored_in_id: inId } : { restored_out_id: outId, restored_in_id: renewedRowId };
  });
  return run();
}

/** Persists rejections; both ids must be existing single-leg rows (fail fast on anything else). */
export function rejectMirrorPairs(pairs: MirrorPairRef[]): { rejected: number } {
  const legExists = db.prepare(
    `SELECT 1 AS ok FROM movements WHERE id = ? AND account_id IS NOT NULL`
  );
  const ins = db.prepare(
    `INSERT OR IGNORE INTO movement_mirror_pair_rejections (out_movement_id, in_movement_id) VALUES (?, ?)`
  );
  let rejected = 0;
  const run = db.transaction(() => {
    for (const p of pairs) {
      if (!legExists.get(p.out_movement_id) || !legExists.get(p.in_movement_id)) {
        throw new Error(
          `mirror pair ${p.out_movement_id}→${p.in_movement_id}: both legs must be existing single-leg movements`
        );
      }
      rejected += Number(ins.run(p.out_movement_id, p.in_movement_id).changes);
    }
  });
  run();
  return { rejected };
}

export function unrejectMirrorPairs(pairs: MirrorPairRef[]): { removed: number } {
  const del = db.prepare(
    `DELETE FROM movement_mirror_pair_rejections WHERE out_movement_id = ? AND in_movement_id = ?`
  );
  let removed = 0;
  for (const p of pairs) {
    removed += Number(del.run(p.out_movement_id, p.in_movement_id).changes);
  }
  return { removed };
}
