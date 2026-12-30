/**
 * The flow identity through a mirror conversion and its undo (`movementMirrorConvert.ts`,
 * `ccPaymentMirrors.ts`). A conversion reshapes bank rows into one transfer; the transfer is the
 * money those rows listed, so it keeps what the user knew them by: the older arrival of its legs
 * (its place in «Últimos movimientos»), the earliest stated event time, and every assignment
 * (category, note, big group, pieces, links). An undo hands it back to the restored legs.
 *
 * Conversion: each leg's flow folds into the transfer's (`mergeFlowInto`), and the transfer's flow
 * answers to the transfer's key (`checking-mv:<transfer>`). Two legs that carry the same kind of
 * assignment with different values are refused ({@link mirrorLegFlowsConflict}, which the candidate
 * list reads to block the pair): one transfer holds one of each, and neither is the user's obvious
 * choice. Equal values (the same note, category or big group on both legs) collapse into one row,
 * which an undo gives back to one leg only. Everything on a leg's flow moves to the transfer, not
 * just the leg's own assignments: the flow is the leg's alone (a bank movement's flow records only
 * that movement and, after a cartola restated it, its earlier listing kept as history), so nothing
 * of another row comes along.
 *
 * What a user sees of it: the arrival orders a card payment's row in «Últimos movimientos»
 * (`latestMovements.ts`, card payment rows); a plain transfer between own accounts has no row there.
 * No surface lists a transfer's note, category or big group (the expense, income and checking lists
 * read single-leg bank rows; the flows table and the checking page show the movement's own note):
 * they are kept on the flow for the undo.
 *
 * The category «internal transfer» is the exception: it says of a single leg what the transfer now is,
 * so it is dropped with the leg, and an undo does not bring it back.
 *
 * Undo: the restored legs have new ids and fresh flows. Each first takes back a flow retired with
 * its own document (`adoptRetiredMovementFlow`: a conversion made before the legs' flows were
 * folded left them retired). Then every restored leg takes the transfer's arrival and event time
 * (the legs' own arrivals were folded into one at conversion: the older of the two), the category
 * and note rows written under the inflow leg's account go back to the inflow leg, and everything
 * else — the transfer's flow itself — goes to the outflow leg. A restored leg's flow answers to
 * the key its line reads when it holds something.
 */
import type { Database } from "better-sqlite3";
import { appFiledCategorySql, CHECKING_INTERNAL_TRANSFER_CC_EXPENSE_SLUG } from "../ccExpenseCategories.js";
import { db } from "../db.js";
import { expenseKeyParts, flowIdForKey, mergeFlowInto, movementFlowId } from "./flowIdentity.js";
import { copyFlowFirstSeen } from "./flowFirstSeen.js";
import { copyFlowEventTime } from "./flowEventTimes.js";
import { adoptRetiredMovementFlow } from "./flowAdoption.js";
import { FLOW_HOLDING_TABLES } from "./flowTriggerSpecs.js";
import type { MirrorPairBlockedReason } from "nw-tracker-contracts/dto/mirrors";

/** Key-named assignment tables (one row per flow, portion and piece), the column that is their value, the code. */
const KEYED_VALUE_TABLES: readonly { table: string; value: (alias: string) => string; ignored?: (alias: string) => string; code: MirrorPairBlockedReason }[] = [
  { table: "flow_categories", value: (a) => `${a}.category_id`, ignored: appFiledCategorySql, code: "conflicting_category" },
  // A note row holding only the declined-category flag (`notes = ''`) carries no note.
  { table: "flow_notes", value: (a) => `NULLIF(${a}.notes, '')`, code: "conflicting_note" },
  { table: "flow_big_groups", value: (a) => `${a}.group_slug`, code: "conflicting_big_group" },
];

/** A deposit link the app matched by itself: it is decided again from the rows each time, so nobody's answer goes with it. */
export const APP_DEPOSIT_LINK_SQL = `(kind = 'funded_deposit' AND link_source = 'auto')`;
const HAND_DEPOSIT_LINK_SQL = `kind = 'funded_deposit' AND link_source = 'manual'`;

/** Why legs cannot become one transfer: the code the panel words, and a line for errors and logs. */
export type MirrorLegConflict = { code: MirrorPairBlockedReason; detail: string };

/**
 * Why two legs' flows cannot become one transfer's flow (null when they can): every claim
 * `mergeFlowInto` would refuse mid-merge or silently drop one of. A refund mark on either leg (the
 * leg is spending coming back, not a transfer leg; `flow_refunds` is one row per flow); two different
 * values of one key-named assignment; pieces on both (one set per flow); a bill link on both on one
 * portion and piece (`idx_flow_links_bill_flow`); a funding link from both legs to one deposit on one
 * portion and piece (`idx_flow_links_funded_deposit`; the link between the two legs is the pairing and
 * is deleted before the fold); a link a person made from either leg to a third row (the transfer would be the
 * other leg's money and that deposit's at once); a financing link of one record on both (`idx_flow_links_financing`);
 * a facturado payment charge of one record on both (`cc_facturado_payment_charges` primary key). The
 * last two hang off card flows and never off a bank leg; they are checked so a refusal is the answer,
 * never a constraint error. Income overrides are deleted before the fold, so they never meet.
 */
export function mirrorLegFlowsConflict(legFlowIds: readonly number[], dbHandle: Database = db): MirrorLegConflict | null {
  for (const f of legFlowIds) {
    if (dbHandle.prepare(`SELECT 1 FROM flow_refunds WHERE flow_id = ?`).get(f) != null) {
      return { code: "refund_marked", detail: `flow ${f} is marked as a refund of spending, not a transfer leg` };
    }
  }
  // Also of one leg alone: a renewal's difference has no row for its other leg yet.
  const legs = JSON.stringify(legFlowIds);
  const elsewhere = dbHandle
    .prepare(`SELECT flow_id FROM flow_links WHERE ${HAND_DEPOSIT_LINK_SQL} AND flow_id IN (SELECT value FROM json_each(?)) AND counterpart_flow_id NOT IN (SELECT value FROM json_each(?))`)
    .pluck()
    .get(legs, legs);
  if (elsewhere != null) return { code: "linked_to_other_deposit", detail: `flow ${String(elsewhere)} is linked by hand to another deposit` };
  if (legFlowIds.length < 2) return null;
  const [a, b] = legFlowIds as [number, number];
  if (a === b) return null;
  for (const { table, value, ignored, code } of KEYED_VALUE_TABLES) {
    const clash = dbHandle
      .prepare(
        `SELECT x.portion, x.piece_seq FROM ${table} x JOIN ${table} y
           ON y.flow_id = ? AND y.portion = x.portion AND y.piece_seq = x.piece_seq
         WHERE x.flow_id = ? AND ${value("x")} IS NOT ${value("y")} ${ignored ? `AND NOT ${ignored("x")} AND NOT ${ignored("y")}` : ""} LIMIT 1`
      )
      .get(b, a) as { portion: string; piece_seq: number } | undefined;
    if (clash) return { code, detail: `both legs carry a different ${table} row (${clash.portion}, piece ${clash.piece_seq})` };
  }
  const both = (sql: string) => dbHandle.prepare(sql).get(a, b) != null;
  if (both(`SELECT 1 FROM flow_parts x WHERE x.flow_id = ? AND EXISTS (SELECT 1 FROM flow_parts y WHERE y.flow_id = ?)`)) {
    return { code: "conflicting_pieces", detail: "both legs are split into pieces" };
  }
  return flowLinksMergeConflict(a, b, dbHandle);
}

/**
 * The links and charges two flows cannot both carry into one (null when they can): `mergeFlowInto`
 * would fail on them mid-merge — a bill link on both on one portion and piece, a funding link from
 * both to one deposit, a financing link or a facturado payment charge of one record on both.
 */
export function flowLinksMergeConflict(a: number, b: number, dbHandle: Database = db): MirrorLegConflict | null {
  const both = (sql: string) => dbHandle.prepare(sql).get(a, b) != null;
  const linkClash = (kind: string, same: string) =>
    both(
      `SELECT 1 FROM flow_links x JOIN flow_links y ON y.kind = x.kind AND y.portion = x.portion AND y.piece_seq = x.piece_seq ${same}
       WHERE x.kind = '${kind}' AND x.flow_id = ? AND y.flow_id = ?`
    );
  if (linkClash("bill", "")) return { code: "conflicting_bill_link", detail: "both legs are linked to a bill" };
  if (linkClash("funded_deposit", `AND y.counterpart_flow_id = x.counterpart_flow_id AND x.counterpart_flow_id NOT IN (${a}, ${b})`)) {
    return { code: "conflicting_deposit_link", detail: "both legs fund the same deposit" };
  }
  if (linkClash("finances_facturado", "AND y.financing_link_id = x.financing_link_id")) {
    return { code: "conflicting_financing_link", detail: "both legs finance the same facturado" };
  }
  if (
    both(
      `SELECT 1 FROM cc_facturado_payment_charges x JOIN cc_facturado_payment_charges y ON y.financing_link_id = x.financing_link_id
       WHERE x.flow_id = ? AND y.flow_id = ?`
    )
  ) {
    return { code: "conflicting_facturado_charge", detail: "both legs pay the same facturado" };
  }
  return null;
}

/** {@link flowLinksMergeConflict}, and what a flow holds once: a refund mark, an income classification, a payment's receipt. Says which. */
export function flowMergeConflict(a: number, b: number, dbHandle: Database = db): string | null {
  for (const table of ["flow_refunds", "flow_income_overrides", "card_payment_receipt_claims"]) {
    const holds = (f: number) => dbHandle.prepare(`SELECT 1 FROM ${table} WHERE flow_id = ? LIMIT 1`).get(f) != null;
    if (holds(a) && holds(b)) return `flows ${a} and ${b} each hold a row in ${table}`;
  }
  return flowLinksMergeConflict(a, b, dbHandle)?.detail ?? null;
}

/**
 * Why a checking debit cannot become a `pago_tarjeta` transfer (null when it can): what was filed on
 * it would mean nothing on a card payment, which is no expense line — a refund mark, a bill link, a
 * split into pieces — or says the money went to a deposit.
 */
export function cardPaymentDebitConflict(debitFlowId: number, dbHandle: Database = db): string | null {
  const has = (sql: string) => dbHandle.prepare(sql).get(debitFlowId) != null;
  if (has(`SELECT 1 FROM flow_refunds WHERE flow_id = ?`)) return "the debit is marked as a refund of spending";
  if (has(`SELECT 1 FROM flow_links WHERE flow_id = ? AND kind = 'bill'`)) return "the debit is linked to a bill";
  if (has(`SELECT 1 FROM flow_parts WHERE flow_id = ?`)) return "the debit is split into pieces";
  if (has(`SELECT 1 FROM card_refund_links WHERE purchase_flow_id = ?`)) return "a refund is linked to the debit";
  if (has(`SELECT 1 FROM flow_links WHERE flow_id = ? AND ${HAND_DEPOSIT_LINK_SQL}`)) return "the debit is linked by hand to a deposit";
  return null;
}

/**
 * Whether anything hangs off a flow: the assignments the flow-retirement triggers keep a flow for (the rows of a table
 * that `ignored` says aside), and a link a person made to it (the credit they said is a withdrawal's), which goes with
 * the flow's last movement.
 */
export function flowHoldsAssignments(flowId: number, dbHandle: Database, ignored: { flow_categories?: string; flow_links?: string } = {}): boolean {
  const aside: Record<string, string | undefined> = ignored;
  if ([...FLOW_HOLDING_TABLES, "flow_links"].some((t) => dbHandle.prepare(`SELECT 1 FROM ${t} WHERE flow_id = ? AND NOT ${aside[t] ?? "0"}`).get(flowId) != null)) return true;
  if (dbHandle.prepare(`SELECT 1 FROM flow_links WHERE counterpart_flow_id = ? AND link_source = 'manual'`).get(flowId) != null) return true;
  return dbHandle.prepare(`SELECT 1 FROM card_refund_links WHERE flow_id = ? OR purchase_flow_id = ?`).get(flowId, flowId) != null;
}

/**
 * The flow answers to `key` (the key its row's lines read), when it holds something: the readers
 * see key-named rows only through it. A flow already answering to the key folds in (its
 * assignments lose to this flow's).
 */
export function answerToKeyWhenHolding(flowId: number, key: string, dbHandle: Database): void {
  if (!flowHoldsAssignments(flowId, dbHandle)) return;
  const parts = expenseKeyParts(key);
  if (!parts) throw new Error(`not an expense purchase key: «${key}»`);
  const holder = flowIdForKey(parts.flowKey, dbHandle);
  if (holder === flowId) return;
  if (holder != null) mergeFlowInto(holder, flowId, "to", dbHandle);
  dbHandle.prepare(`UPDATE flows SET legacy_key = ? WHERE id = ?`).run(parts.flowKey, flowId);
}

function eventTimeOf(flowId: number, dbHandle: Database): string | null {
  return (dbHandle.prepare(`SELECT occurred_at FROM flow_event_times WHERE flow_id = ?`).get(flowId) as { occurred_at: string } | undefined)
    ?.occurred_at ?? null;
}

/** Drops the category that only said «this row is half of an internal transfer». */
function dropInternalTransferCategory(legFlowId: number, dbHandle: Database): void {
  dbHandle
    .prepare(`DELETE FROM flow_categories WHERE flow_id = ? AND category_id IN (SELECT id FROM cc_expense_categories WHERE slug = ?)`)
    .run(legFlowId, CHECKING_INTERNAL_TRANSFER_CC_EXPENSE_SLUG);
}

/**
 * Folds the legs' flows into the transfer's, before the legs are deleted. The caller has checked
 * {@link mirrorLegFlowsConflict}. The earliest stated event time is the one kept (a flow keeps the
 * first time it is given), the older arrival stays (`mergeFlowInto`).
 */
export function foldMirrorLegFlowsIntoTransfer(
  transferMovementId: number,
  transferKey: string,
  legMovementIds: readonly number[],
  dbHandle: Database = db
): void {
  const transferFlow = movementFlowId(transferMovementId, dbHandle);
  const legs = legMovementIds
    .map((id, i) => {
      const flow = movementFlowId(id, dbHandle);
      return { flow, at: eventTimeOf(flow, dbHandle), i };
    })
    .sort((x, y) => (x.at == null ? 1 : 0) - (y.at == null ? 1 : 0) || (x.at ?? "").localeCompare(y.at ?? "") || x.i - y.i);
  // Of two categories on one portion and piece, what the app filed by itself gives way to the other.
  const giveWay = dbHandle.prepare(
    `DELETE FROM flow_categories WHERE flow_id = ? AND ${appFiledCategorySql()} AND EXISTS (SELECT 1 FROM flow_categories o
       WHERE o.flow_id = ? AND o.portion = flow_categories.portion AND o.piece_seq = flow_categories.piece_seq AND NOT ${appFiledCategorySql("o")})`
  );
  for (const leg of legs) for (const other of legs) if (leg !== other) giveWay.run(leg.flow, other.flow);
  legs.forEach((leg, n) => {
    if (leg.flow === transferFlow) return;
    dropInternalTransferCategory(leg.flow, dbHandle);
    // The first leg's rows win over the fresh transfer's (it has none); a second leg's equal row is the same assignment.
    mergeFlowInto(leg.flow, transferFlow, n === 0 ? "from" : "to", dbHandle);
  });
  answerToKeyWhenHolding(transferFlow, transferKey, dbHandle);
}

/** The category and note rows filed under `accountId` on the transfer's flow go to the leg's flow (the leg's own win). */
function moveAccountRowsToLeg(transferFlow: number, legFlow: number, accountId: number, dbHandle: Database): void {
  for (const table of ["flow_categories", "flow_notes"]) {
    dbHandle
      .prepare(
        `DELETE FROM ${table} WHERE flow_id = ? AND EXISTS (SELECT 1 FROM ${table} x
           WHERE x.flow_id = ? AND x.account_id = ? AND x.portion = ${table}.portion AND x.piece_seq = ${table}.piece_seq)`
      )
      .run(legFlow, transferFlow, accountId);
    dbHandle.prepare(`UPDATE ${table} SET flow_id = ? WHERE flow_id = ? AND account_id = ?`).run(legFlow, transferFlow, accountId);
  }
}

export type RestoredMirrorLeg = { movementId: number; accountId: number; key: () => string };

/**
 * Hands the transfer's flow back to the restored legs, before the transfer is deleted (see the
 * module comment). `out` takes the transfer's flow; `inn` (absent for a card payment, whose card
 * side was never a movement) takes the arrival, the event time and the category and note rows
 * written under its account. Each leg's `key` is read once its listing is restored.
 */
export function restoreMirrorLegFlows(
  transferMovementId: number,
  out: RestoredMirrorLeg,
  inn: RestoredMirrorLeg | null,
  dbHandle: Database = db
): { finish: () => void } {
  const transferFlow = movementFlowId(transferMovementId, dbHandle);
  for (const leg of inn ? [out, inn] : [out]) adoptRetiredMovementFlow(leg.movementId, dbHandle);
  if (inn) {
    const inFlow = movementFlowId(inn.movementId, dbHandle);
    copyFlowFirstSeen(transferFlow, inFlow, dbHandle);
    copyFlowEventTime(transferFlow, inFlow, dbHandle);
    if (inn.accountId !== out.accountId) moveAccountRowsToLeg(transferFlow, inFlow, inn.accountId, dbHandle);
  }
  const outFlow = movementFlowId(out.movementId, dbHandle);
  mergeFlowInto(transferFlow, outFlow, "from", dbHandle);
  // Keys are given once the transfer is gone (its evidence no longer on the outflow leg's flow).
  return {
    finish: () => {
      for (const leg of inn ? [out, inn] : [out]) answerToKeyWhenHolding(movementFlowId(leg.movementId, dbHandle), leg.key(), dbHandle);
    },
  };
}
