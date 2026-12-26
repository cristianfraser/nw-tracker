/**
 * A person's answer on /flows/deposits/reconciliation: these bank credits are that withdrawal's money, or that wire
 * sent back. The page offers the credits (`CapitalReturnOffers`), and only what it offers at the time of the write is
 * accepted, so a credit that found another explanation since is refused.
 *
 * What is written, and why it stays a link, is in `handReturnLinks.ts`.
 */
import { db } from "./db.js";
import { movementFlowId } from "./flows/flowIdentity.js";
import { classifyDepositsReconciliation, type ReturnCredit } from "./flowsDepositsReconciliation.js";
import { handReturnLinks } from "./handReturnLinks.js";
import { InputError } from "./inputError.js";
import { movementWrite } from "./movementWrites.js";

const sameSet = (a: readonly number[], b: readonly number[]) => a.length === b.length && new Set(b).size === b.length && b.every((id) => a.includes(id));

/** The set of credits the page offers for the withdrawal that is exactly `creditIds`, or null. */
function offeredSet(withdrawalId: number, creditIds: readonly number[]): ReturnCredit[] | null {
  const page = classifyDepositsReconciliation();
  const rows = [...page.redemptions, ...page.sent_back_wires].filter((r) => r.movement_id === withdrawalId);
  return rows.flatMap((r) => r.offers).find((set) => sameSet(set.map((c) => c.movement_id), creditIds)) ?? null;
}

function linkReturn(withdrawalId: number, credit: ReturnCredit, sharedClp: number): void {
  db.prepare(
    `INSERT INTO flow_links (flow_id, kind, counterpart_flow_id, account_id, payment_clp, amortization_clp, link_source)
     VALUES (?, 'funded_deposit', ?, ?, ?, 0, 'manual')`
  ).run(movementFlowId(withdrawalId), movementFlowId(credit.movement_id), credit.account_id, sharedClp);
}

export function confirmCapitalReturn(withdrawalId: number, creditIds: readonly number[]): { linked: number } {
  return db.transaction(() =>
    movementWrite(() => {
      const credits = offeredSet(withdrawalId, creditIds);
      if (credits == null) throw new InputError(`movement ${withdrawalId} and credit ${creditIds.join(", ")} are not offered as one withdrawal`, 409);
      for (const c of credits) linkReturn(withdrawalId, c, Math.round(c.amount_clp));
      return { linked: credits.length };
    })
  )();
}

/**
 * The withdrawal was taken in cash and `creditId`, a cash deposit of any amount, is what was deposited of it; null when
 * none was (`cashWithdrawals.ts`).
 */
export function confirmCashWithdrawal(withdrawalId: number, creditId: number | null): { shared_clp: number } {
  return db.transaction(() =>
    movementWrite(() => {
      const row = classifyDepositsReconciliation().redemptions.find((r) => r.movement_id === withdrawalId);
      const credit = row?.cash_credits?.find((c) => c.movement_id === creditId) ?? null;
      if (row?.cash_credits == null || (creditId != null && credit == null)) {
        throw new InputError(`movement ${withdrawalId}${creditId == null ? "" : ` and credit ${creditId}`} cannot be answered as taken in cash`, 409);
      }
      db.prepare(`INSERT INTO flow_cash_withdrawals (flow_id) VALUES (?)`).run(movementFlowId(withdrawalId));
      if (credit == null) return { shared_clp: 0 };
      const shared_clp = Math.min(Math.round(row.amount_clp), Math.round(credit.amount_clp));
      linkReturn(withdrawalId, credit, shared_clp);
      return { shared_clp };
    })
  )();
}

/**
 * What a person filed the spent cash under goes with its expense line: left behind, it would keep the withdrawal out of
 * the mirror pairs as spending. A line divided in parts holds more than a category, so those are taken off first.
 */
function forgetCashExpense(withdrawalId: number): void {
  const flowId = movementFlowId(withdrawalId);
  if (db.prepare(`SELECT 1 FROM flow_parts WHERE flow_id = ?`).get(flowId) != null) {
    throw new InputError(`the expense of cash withdrawal ${withdrawalId} is divided in parts: remove them first`, 409);
  }
  db.prepare(`DELETE FROM flow_categories WHERE flow_id = ?`).run(flowId);
}

/** Takes the answer back: the withdrawal and its credits are offered again. */
export function undoCapitalReturn(withdrawalId: number): { removed: number } {
  return db.transaction(() =>
    movementWrite(() => {
      const links = handReturnLinks().filter((l) => l.withdrawal_movement_id === withdrawalId);
      const cash = db.prepare(`DELETE FROM flow_cash_withdrawals WHERE flow_id = (SELECT flow_id FROM movements WHERE id = ?)`).run(withdrawalId).changes > 0;
      if (cash) forgetCashExpense(withdrawalId);
      if (links.length === 0 && !cash) throw new InputError(`nobody linked movement ${withdrawalId} to a bank credit`, 409);
      const unlink = db.prepare(`DELETE FROM flow_links WHERE kind = 'funded_deposit' AND link_source = 'manual' AND flow_id = ? AND counterpart_flow_id = ?`);
      for (const l of links) unlink.run(movementFlowId(l.withdrawal_movement_id), movementFlowId(l.credit_movement_id));
      return { removed: links.length };
    })
  )();
}
