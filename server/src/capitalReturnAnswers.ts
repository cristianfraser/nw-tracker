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

const sameSet = (a: readonly number[], b: readonly number[]) => a.length === b.length && new Set([...a, ...b]).size === a.length;

/** The set of credits the page offers for the withdrawal that is exactly `creditIds`, or null. */
function offeredSet(withdrawalId: number, creditIds: readonly number[]): ReturnCredit[] | null {
  const page = classifyDepositsReconciliation();
  const rows = [...page.redemptions, ...page.sent_back_wires].filter((r) => r.movement_id === withdrawalId);
  return rows.flatMap((r) => r.offers).find((set) => sameSet(set.map((c) => c.movement_id), creditIds)) ?? null;
}

export function confirmCapitalReturn(withdrawalId: number, creditIds: readonly number[]): { linked: number } {
  return db.transaction(() =>
    movementWrite(() => {
      const credits = offeredSet(withdrawalId, creditIds);
      if (credits == null) throw new InputError(`movement ${withdrawalId} and credit ${creditIds.join(", ")} are not offered as one withdrawal`, 409);
      const link = db.prepare(
        `INSERT INTO flow_links (flow_id, kind, counterpart_flow_id, account_id, payment_clp, amortization_clp, link_source)
         VALUES (?, 'funded_deposit', ?, ?, ?, 0, 'manual')`
      );
      const from = movementFlowId(withdrawalId);
      for (const c of credits) link.run(from, movementFlowId(c.movement_id), c.account_id, Math.round(c.amount_clp));
      return { linked: credits.length };
    })
  )();
}

/** Takes the answer back: the withdrawal and its credits are offered again. */
export function undoCapitalReturn(withdrawalId: number): { removed: number } {
  return db.transaction(() =>
    movementWrite(() => {
      const links = handReturnLinks().filter((l) => l.withdrawal_movement_id === withdrawalId);
      if (links.length === 0) throw new InputError(`nobody linked movement ${withdrawalId} to a bank credit`, 409);
      const unlink = db.prepare(`DELETE FROM flow_links WHERE kind = 'funded_deposit' AND link_source = 'manual' AND flow_id = ? AND counterpart_flow_id = ?`);
      for (const l of links) unlink.run(movementFlowId(l.withdrawal_movement_id), movementFlowId(l.credit_movement_id));
      return { removed: links.length };
    })
  )();
}
