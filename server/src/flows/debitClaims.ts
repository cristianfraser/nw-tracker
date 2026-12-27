/**
 * What the deposit links on file already take of a debit (`flow_links`, kind `funded_deposit`): together they never
 * take more pesos than left the account. A debit may fund part of a deposit and a deposit may have several debits, so
 * the rule is on the pesos, over every portion and piece of the debit.
 *
 * A link a person made is an answer about its debit: no matcher searches a deposit for that debit, or offers the linked
 * deposit to another. A link the app made is its guess, built again on every sync, and gives way to a person's.
 *
 * Every writer of a link calls {@link claimDebit} first. It bounds only new links: one already on file above its debit
 * stays readable, and nothing is added to it. A debit whose flow is no peso bank row (a card purchase, a dollar
 * withdrawal) has no bound here.
 */
import type { Database } from "better-sqlite3";
import { db } from "../db.js";
import type { CheckingPortion } from "../expenseKeys.js";
import { MOVEMENT_CLP_LEG_SQL } from "../movementAmounts.js";

/** A link as the claim reads it; portion and piece name the row it may restate. */
export type DebitClaim = {
  flowId: number;
  portion: string;
  pieceSeq: number;
  counterpartFlowId: number;
  paymentClp: number;
  source: "auto" | "manual";
};

type ClaimSlot = Pick<DebitClaim, "flowId" | "portion" | "pieceSeq" | "counterpartFlowId">;

/** The pesos of debit `flowId` no link takes, the one in `slot` itself left out; null when the flow is no peso bank row that paid out. */
function restOfDebit(slot: ClaimSlot, sources: readonly string[], dbHandle: Database): number | null {
  const pesos = dbHandle
    .prepare(`SELECT MAX(ABS(ROUND(${MOVEMENT_CLP_LEG_SQL}))) FROM movements WHERE flow_id = ? AND account_id IS NOT NULL AND ${MOVEMENT_CLP_LEG_SQL} < 0`)
    .pluck()
    .get(slot.flowId) as number | null;
  if (pesos == null) return null;
  const taken = dbHandle
    .prepare(
      `SELECT COALESCE(SUM(payment_clp), 0) FROM flow_links
       WHERE kind = 'funded_deposit' AND flow_id = ? AND link_source IN (SELECT value FROM json_each(?))
         AND NOT (portion = ? AND piece_seq = ? AND counterpart_flow_id = ?)`
    )
    .pluck()
    .get(slot.flowId, JSON.stringify(sources), slot.portion, slot.pieceSeq, slot.counterpartFlowId) as number;
  return pesos - taken;
}

/** Whether the debit still has the pesos of `claim`, counting every link on file. */
export function debitCanFund(claim: Omit<DebitClaim, "source">, dbHandle: Database = db): boolean {
  const rest = restOfDebit(claim, ["auto", "manual"], dbHandle);
  return rest == null || Math.round(claim.paymentClp) <= rest;
}

/** Takes the pesos of a link about to be written: the app's own links give way to a person's, and one that does not fit throws. */
export function claimDebit(claim: DebitClaim, dbHandle: Database = db): void {
  if (debitCanFund(claim, dbHandle)) return;
  const rest = restOfDebit(claim, claim.source === "manual" ? ["manual"] : ["auto", "manual"], dbHandle)!;
  const wanted = Math.round(claim.paymentClp);
  if (wanted > rest) {
    throw new Error(`flow ${claim.flowId}: a deposit link of ${wanted} pesos, and the deposits already linked to that debit leave ${rest} of it`);
  }
  dbHandle.prepare(`DELETE FROM flow_links WHERE kind = 'funded_deposit' AND link_source = 'auto' AND flow_id = ?`).run(claim.flowId);
}

/** Whether a person linked debit `flowId` to deposit `counterpartFlowId`, on any portion or piece. */
export function handLinkExists(flowId: number, counterpartFlowId: number): boolean {
  return db.prepare(`SELECT 1 FROM flow_links WHERE kind = 'funded_deposit' AND link_source = 'manual' AND flow_id = ? AND counterpart_flow_id = ?`).get(flowId, counterpartFlowId) != null;
}

export type HandLink = { debit_movement_id: number; deposit_flow_id: number; payment_clp: number; portion: CheckingPortion };

/** The links a person made from a row that paid out to a deposit. */
export function handLinksOfDebits(): HandLink[] {
  return db
    .prepare(
      `SELECT m.id AS debit_movement_id, l.counterpart_flow_id AS deposit_flow_id, l.payment_clp, l.portion
       FROM flow_links l JOIN movements m ON m.flow_id = l.flow_id AND m.account_id IS NOT NULL
       WHERE l.kind = 'funded_deposit' AND l.link_source = 'manual' ORDER BY l.rowid`
    )
    .all() as HandLink[];
}
