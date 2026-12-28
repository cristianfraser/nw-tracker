/**
 * A person's answer on /flows/deposits/reconciliation: these bank credits are that withdrawal's money, or that wire
 * sent back. The page offers the credits (`CapitalReturnOffers`), and only what it offers at the time of the write is
 * accepted, so a credit that found another explanation since is refused.
 *
 * What is written, and why it stays a link, is in `handReturnLinks.ts`.
 */
import { listCashWithdrawals } from "./cashWithdrawals.js";
import { db } from "./db.js";
import { claimDebit } from "./flows/debitClaims.js";
import { movementFlowId } from "./flows/flowIdentity.js";
import { WHOLE_FLOW_PIECE } from "./flows/flowKeyedAssignments.js";
import { classifyDepositsReconciliation, type ReturnCredit } from "./flowsDepositsReconciliation.js";
import { handReturnLinks } from "./handReturnLinks.js";
import { InputError } from "./inputError.js";
import { minorAmountSql } from "./moneySql.js";
import { MOVEMENT_CLP_LEG_SQL } from "./movementAmounts.js";
import { statedMovementOrder } from "./movementStatedOrder.js";
import { movementWrite } from "./movementWrites.js";
import { forgetWithdrawalAnswer, recordWithdrawalAnswer } from "./withdrawalAnswers.js";

const sameSet = (a: readonly number[], b: readonly number[]) => a.length === b.length && new Set(b).size === b.length && b.every((id) => a.includes(id));

/** The set of credits the page offers for the withdrawal that is exactly `creditIds`, or null. */
function offeredSet(withdrawalId: number, creditIds: readonly number[]): ReturnCredit[] | null {
  const page = classifyDepositsReconciliation();
  const rows = [...page.redemptions, ...page.sent_back_wires].filter((r) => r.movement_id === withdrawalId);
  return rows.flatMap((r) => r.offers).find((set) => sameSet(set.map((c) => c.movement_id), creditIds)) ?? null;
}

function linkReturn(withdrawalId: number, credit: Pick<ReturnCredit, "movement_id" | "account_id">, sharedClp: number): void {
  const [flowId, counterpartFlowId] = [movementFlowId(withdrawalId), movementFlowId(credit.movement_id)];
  claimDebit({ flowId, portion: "gastos", pieceSeq: WHOLE_FLOW_PIECE, counterpartFlowId, paymentClp: sharedClp, source: "manual" });
  db.prepare(
    `INSERT INTO flow_links (flow_id, kind, counterpart_flow_id, account_id, payment_clp, amortization_clp, link_source)
     VALUES (?, 'funded_deposit', ?, ?, ?, 0, 'manual')`
  ).run(flowId, counterpartFlowId, credit.account_id, sharedClp);
}

export function confirmCapitalReturn(withdrawalId: number, creditIds: readonly number[]): { linked: number } {
  return db.transaction(() =>
    movementWrite(() => {
      const credits = offeredSet(withdrawalId, creditIds);
      if (credits == null) throw new InputError(`movement ${withdrawalId} and credit ${creditIds.join(", ")} are not offered as one withdrawal`, 409);
      for (const c of credits) linkReturn(withdrawalId, c, Math.round(c.amount_clp));
      recordWithdrawalAnswer(withdrawalId, movementFlowId(withdrawalId));
      return { linked: credits.length };
    })
  )();
}

/**
 * How many pesos of a withdrawal taken in cash each of its deposits is. When together they are more than the withdrawal,
 * the largest has the other cash (of equals, the later): a deposit is only added while part of the withdrawal is not
 * deposited, so the excess is always less than it, and no deposit shares nothing. The order they were added in changes nothing.
 */
function shareCash(withdrawn: number, deposits: readonly { id: number; occurred_on: string; pesos: number }[]): Map<number, number> {
  const excess = Math.max(0, deposits.reduce((s, d) => s + d.pesos, 0) - withdrawn);
  const order = statedMovementOrder();
  const [largest] = [...deposits].sort((a, b) => b.pesos - a.pesos || b.occurred_on.localeCompare(a.occurred_on) || order(a.id, b.id));
  return new Map(deposits.map((d) => [d.id, d === largest ? d.pesos - excess : d.pesos]));
}

function cashMovement(id: number) {
  const row = db.prepare(`SELECT account_id, occurred_on, ABS(${MOVEMENT_CLP_LEG_SQL}) AS pesos FROM movements WHERE id = ?`).get(id);
  const { pesos, ...r } = row as { account_id: number; occurred_on: string; pesos: number };
  return { id, ...r, pesos: Math.round(pesos) };
}

const cashDepositsOf = (withdrawalId: number): number[] => handReturnLinks().filter((l) => l.withdrawal_movement_id === withdrawalId).map((l) => l.credit_movement_id);

/**
 * Makes `creditIds` the deposits of a cash withdrawal, each with its pesos ({@link shareCash}); the links that stay are kept,
 * and so is what a person filed the spent part under. Parts it was divided in must still fit in it.
 */
function setCashDeposits(withdrawalId: number, creditIds: readonly number[]): { shared_clp: number } {
  const flowId = movementFlowId(withdrawalId);
  const withdrawn = cashMovement(withdrawalId).pesos;
  const deposits = creditIds.map(cashMovement);
  const shares = shareCash(withdrawn, deposits);
  const shared_clp = [...shares.values()].reduce((s, v) => s + v, 0);
  const parts = db.prepare(`SELECT COALESCE(SUM(${minorAmountSql("p.amount_minor", "f.currency")}), 0) FROM flow_parts p JOIN flows f ON f.id = p.flow_id WHERE p.flow_id = ?`).pluck().get(flowId) as number;
  if (parts > withdrawn - shared_clp) {
    throw new InputError(`the expense of cash withdrawal ${withdrawalId} is divided in parts of more than what is left of it: remove them first`, 409);
  }
  const before = new Set(cashDepositsOf(withdrawalId));
  // The answer is set aside while its links change: a link that goes takes a standing answer with it.
  forgetWithdrawalAnswer(flowId);
  const unlink = db.prepare(`DELETE FROM flow_links WHERE kind = 'funded_deposit' AND link_source = 'manual' AND flow_id = ? AND counterpart_flow_id = ?`);
  const restate = db.prepare(`UPDATE flow_links SET payment_clp = ? WHERE kind = 'funded_deposit' AND link_source = 'manual' AND flow_id = ? AND counterpart_flow_id = ? AND payment_clp <> ?`);
  for (const id of before) if (!shares.has(id)) unlink.run(flowId, movementFlowId(id));
  for (const d of deposits) {
    const pesos = shares.get(d.id)!;
    if (before.has(d.id)) restate.run(pesos, flowId, movementFlowId(d.id), pesos);
    else linkReturn(withdrawalId, { movement_id: d.id, account_id: d.account_id }, pesos);
  }
  recordWithdrawalAnswer(withdrawalId, flowId);
  return { shared_clp };
}

/**
 * The withdrawal was taken in cash (`cashWithdrawals.ts`) and `creditId`, a cash deposit of any amount, is part of it; null
 * when none of it was deposited. On a withdrawal already answered so, the deposit is one more part.
 */
export function confirmCashWithdrawal(withdrawalId: number, creditId: number | null): { shared_clp: number } {
  return db.transaction(() =>
    movementWrite(() => {
      const row = classifyDepositsReconciliation().redemptions.find((r) => r.movement_id === withdrawalId);
      const accepted = row?.cash_search != null && (creditId == null ? !row.taken_in_cash : row.cash_search.credits.includes(creditId));
      if (!accepted) {
        throw new InputError(`movement ${withdrawalId}${creditId == null ? "" : ` and credit ${creditId}`} cannot be answered as taken in cash`, 409);
      }
      db.prepare(`INSERT INTO flow_cash_withdrawals (flow_id) VALUES (?) ON CONFLICT DO NOTHING`).run(movementFlowId(withdrawalId));
      return setCashDeposits(withdrawalId, [...cashDepositsOf(withdrawalId), ...(creditId == null ? [] : [creditId])]);
    })
  )();
}

/** One of several deposits is not part of the cash withdrawal after all; the only one is taken off by undoing the answer. */
export function removeCashDeposit(withdrawalId: number, creditId: number): { shared_clp: number } {
  return db.transaction(() =>
    movementWrite(() => {
      const deposits = listCashWithdrawals().some((w) => w.movement_id === withdrawalId) ? cashDepositsOf(withdrawalId) : [];
      if (!deposits.includes(creditId) || deposits.length < 2) {
        throw new InputError(`credit ${creditId} is not one of several deposits of cash withdrawal ${withdrawalId}`, 409);
      }
      return setCashDeposits(withdrawalId, deposits.filter((id) => id !== creditId));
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
      if (links.length === 0 && !cash) throw new InputError(`nobody linked movement ${withdrawalId} to a bank credit`, 409);
      forgetWithdrawalAnswer(movementFlowId(withdrawalId));
      if (cash) forgetCashExpense(withdrawalId);
      const unlink = db.prepare(`DELETE FROM flow_links WHERE kind = 'funded_deposit' AND link_source = 'manual' AND flow_id = ? AND counterpart_flow_id = ?`);
      for (const l of links) unlink.run(movementFlowId(l.withdrawal_movement_id), movementFlowId(l.credit_movement_id));
      return { removed: links.length };
    })
  )();
}
