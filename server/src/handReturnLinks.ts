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
import { db } from "./db.js";
import { listMovementBalanceCashAccountIds } from "./movementBalanceCashAccounts.js";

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

/** By credit, the pesos of it that are a withdrawal's; what is left is a deposit of its own (`cashWithdrawals.ts`). */
export function linkedPesosByCredit(): Map<number, number> {
  const out = new Map<number, number>();
  for (const l of handReturnLinks()) out.set(l.credit_movement_id, (out.get(l.credit_movement_id) ?? 0) + l.shared_clp);
  return out;
}

export function handReturnLinks(): HandReturnLink[] {
  const banks = new Set(listMovementBalanceCashAccountIds());
  const checking = listCheckingRoleAccountIds();
  const rows = db
    .prepare(
      `SELECT o.id AS withdrawal_movement_id, o.account_id AS withdrawal_account_id, c.id AS credit_movement_id, c.account_id AS credit_account_id, l.payment_clp AS shared_clp
       FROM flow_links l
       JOIN movements o ON o.flow_id = l.flow_id AND o.account_id IS NOT NULL AND o.amount_minor < 0
       JOIN movements c ON c.flow_id = l.counterpart_flow_id AND c.account_id IS NOT NULL AND c.amount_minor > 0
       WHERE l.kind = 'funded_deposit' AND l.link_source = 'manual'
       ORDER BY l.rowid`
    )
    .all() as Omit<HandReturnLink, "sent_back">[];
  return rows
    .map((r) => ({ ...r, sent_back: r.withdrawal_account_id === r.credit_account_id }))
    .filter((r) => banks.has(r.credit_account_id) && (r.sent_back || !checking.has(r.withdrawal_account_id)));
}
