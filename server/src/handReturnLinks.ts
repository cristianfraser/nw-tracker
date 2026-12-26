/**
 * The bank credits a person said are the money of a withdrawal (`capitalReturnAnswers.ts`): a `funded_deposit` link made
 * by hand from the withdrawal to each credit, so a wire paid in parts has one link per part. No other hand link goes
 * from an investment to a checking account, or from an account to itself, so the two ends say what the link is:
 *  - the withdrawal is on another account than a checking one: an investment paid out;
 *  - both are on one checking account: a wire to a fund, sent back.
 *
 * It stays a link and is never made one transfer: a transfer takes one day and one arrival, and undoing the answer is
 * deleting the link. So neither end is a leg of a mirror pair, and a wire sent back funds no deposit.
 */
import { listCheckingRoleAccountIds } from "./checkingCartolaLoaders.js";
import type { Database } from "better-sqlite3";
import { db } from "./db.js";
import { MOVEMENT_CLP_LEG_SQL } from "./movementAmounts.js";
import { listMovementBalanceCashAccountIds } from "./movementBalanceCashAccounts.js";
import { moveLostWithdrawalAnswer, moveWithdrawalAnswer } from "./withdrawalAnswers.js";

export type HandReturnLink = {
  withdrawal_movement_id: number;
  withdrawal_account_id: number;
  credit_movement_id: number;
  credit_account_id: number;
  /** The pesos both movements share: all of the credit, unless a cash deposit is not the withdrawal's amount. */
  shared_clp: number;
  /** The bank gave a wire back to the account it left. */
  sent_back: boolean;
};

/**
 * By credit linked to a withdrawal, the pesos of it that are not the withdrawal's: a deposit of its own
 * (`cashWithdrawals.ts`), 0 when all of it is. What a person says of a linked credit (its kind, a refund, out of income)
 * is said of these alone, so the pesos both share count once whatever it is.
 */
export function restOfLinkedCredits(): Map<number, number> {
  const pesosOf = db.prepare(`SELECT ${MOVEMENT_CLP_LEG_SQL} FROM movements WHERE id = ?`).pluck();
  const out = new Map<number, number>();
  for (const l of handReturnLinks()) {
    const rest = (out.get(l.credit_movement_id) ?? Math.round(pesosOf.get(l.credit_movement_id) as number)) - l.shared_clp;
    if (rest < 0) throw new Error(`credit ${l.credit_movement_id} is linked to withdrawals for more pesos than it has`);
    out.set(l.credit_movement_id, rest);
  }
  return out;
}

/** By movement of a link, withdrawal or credit, the other side's account, to name it beside the row; a wire sent back has none. */
export function linkedAccountsByMovement(): Map<number, Set<number>> {
  const out = new Map<number, Set<number>>();
  const add = (id: number, account: number) => out.set(id, (out.get(id) ?? new Set()).add(account));
  for (const l of handReturnLinks()) {
    if (l.sent_back) continue;
    add(l.withdrawal_movement_id, l.credit_account_id);
    add(l.credit_movement_id, l.withdrawal_account_id);
  }
  return out;
}

export function handReturnLinks(dbHandle: Database = db): HandReturnLink[] {
  const banks = new Set(listMovementBalanceCashAccountIds());
  const checking = listCheckingRoleAccountIds();
  const rows = dbHandle
    .prepare(
      `SELECT o.id AS withdrawal_movement_id, o.account_id AS withdrawal_account_id, c.id AS credit_movement_id, c.account_id AS credit_account_id, l.payment_clp AS shared_clp
       FROM flow_links l
       JOIN movements o ON o.flow_id = l.flow_id AND o.account_id IS NOT NULL AND o.amount_minor < 0
       JOIN movements c ON c.flow_id = l.counterpart_flow_id AND c.account_id IS NOT NULL AND c.amount_minor > 0
       WHERE l.kind = 'funded_deposit' AND l.link_source = 'manual'
       ORDER BY o.id, c.occurred_on, c.id`
    )
    .all() as Omit<HandReturnLink, "sent_back">[];
  return rows
    .map((r) => ({ ...r, sent_back: r.withdrawal_account_id === r.credit_account_id }))
    .filter((r) => banks.has(r.credit_account_id) && (r.sent_back || !checking.has(r.withdrawal_account_id)));
}

/**
 * Bank row `movementId` goes and `keptMovementId` stands for its money: a person's answer about it moves to the kept row.
 * It is taken back whole, so the page asks again, when it can no longer hold: the kept row is a transfer, which says
 * itself where the money went, or it has an answer of its own. Call it before the flows merge.
 */
export function moveHandReturnAnswer(movementId: number, keptMovementId: number, dbHandle: Database = db): void {
  const links = handReturnLinks(dbHandle);
  const names = (l: HandReturnLink, id: number) => l.withdrawal_movement_id === id || l.credit_movement_id === id;
  const moving = links.filter((l) => names(l, movementId));
  const flowOf = (id: number) => dbHandle.prepare(`SELECT flow_id FROM movements WHERE id = ?`).pluck().get(id) as number;
  const keptIsTransfer = dbHandle.prepare(`SELECT account_id FROM movements WHERE id = ?`).pluck().get(keptMovementId) == null;
  if (moving.length === 0) {
    if (!keptIsTransfer) moveLostWithdrawalAnswer(movementId, flowOf(movementId), flowOf(keptMovementId), dbHandle);
    return;
  }
  if (keptIsTransfer || links.some((l) => names(l, keptMovementId))) {
    const takeBack = dbHandle.prepare(`DELETE FROM flow_links WHERE kind = 'funded_deposit' AND link_source = 'manual' AND flow_id = ?`);
    for (const id of new Set(moving.map((l) => l.withdrawal_movement_id))) takeBack.run(flowOf(id));
    return;
  }
  moveWithdrawalAnswer(flowOf(movementId), flowOf(keptMovementId), dbHandle);
  for (const end of ["flow_id", "counterpart_flow_id"]) {
    dbHandle
      .prepare(`UPDATE flow_links SET ${end} = ? WHERE kind = 'funded_deposit' AND link_source = 'manual' AND ${end} = ?`)
      .run(flowOf(keptMovementId), flowOf(movementId));
  }
}
