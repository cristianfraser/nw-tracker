/**
 * That a person said where a withdrawal's money, or a wire's, went (`flow_withdrawal_answers`; what they said is in
 * `handReturnLinks.ts` and `cashWithdrawals.ts`). The answer is the person's own work, so one the app takes back raises
 * `withdrawal-answer:<movement>`, whatever the movement's age: its bank row was deleted, or stopped being the money.
 *
 * A trigger on `flow_links` marks the row when a link goes. The condition is raised once per answer lost, at the end of
 * the write (`expenseAssignmentWrites.ts`) or by the nightly ledger check. It ends when the movement is answered again,
 * or becomes a transfer, which says itself where the money went. Closed by hand, it stays closed.
 */
import type { Database } from "better-sqlite3";
import { openAppMessageKeys, raiseConditionOnce, resolveAppMessages } from "./appMessages.js";
import { db } from "./db.js";
import { MOVEMENT_CLP_LEG_SQL } from "./movementAmounts.js";

const WITHDRAWAL_ANSWER_KEY_PREFIX = "withdrawal-answer:";

/** The person answered: the row stands, and the condition of an earlier answer that was lost ends. */
export function recordWithdrawalAnswer(movementId: number, flowId: number): void {
  db.prepare(`INSERT INTO flow_withdrawal_answers (flow_id) VALUES (?) ON CONFLICT (flow_id) DO UPDATE SET state = 'stands'`).run(flowId);
  resolveAppMessages(`${WITHDRAWAL_ANSWER_KEY_PREFIX}${movementId}`);
}

/** The person takes the answer back, or changes it. Call it before its links go, or they mark it as lost. */
export function forgetWithdrawalAnswer(flowId: number): void {
  db.prepare(`DELETE FROM flow_withdrawal_answers WHERE flow_id = ?`).run(flowId);
}

/** The answer of flow `from` is now `to`'s; one that `to` lost before gives way. */
export function moveWithdrawalAnswer(from: number, to: number, dbHandle: Database): void {
  if (dbHandle.prepare(`SELECT 1 FROM flow_withdrawal_answers WHERE flow_id = ?`).get(from) == null) return;
  dbHandle.prepare(`DELETE FROM flow_withdrawal_answers WHERE flow_id = ?`).run(to);
  dbHandle.prepare(`UPDATE flow_withdrawal_answers SET flow_id = ? WHERE flow_id = ?`).run(to, from);
}

/**
 * A withdrawal whose answer was lost is now `to`'s: still waiting there. One whose condition is open is said again, as the
 * condition names the movement; one the person closed stays closed.
 */
export function moveLostWithdrawalAnswer(movementId: number, from: number, to: number, dbHandle: Database): void {
  const has = dbHandle.prepare(`SELECT state FROM flow_withdrawal_answers WHERE flow_id = ?`).pluck();
  const state = has.get(from);
  if (state == null || state === "stands" || has.get(to) != null) return;
  moveWithdrawalAnswer(from, to, dbHandle);
  if (openAppMessageKeys(WITHDRAWAL_ANSWER_KEY_PREFIX).includes(`${WITHDRAWAL_ANSWER_KEY_PREFIX}${movementId}`)) {
    dbHandle.prepare(`UPDATE flow_withdrawal_answers SET state = 'taken_back' WHERE flow_id = ?`).run(to);
  }
}

/** Raises each answer lost and not announced yet, and ends the conditions of those that wait for no answer. Returns the keys raised. */
export function settleWithdrawalAnswerConditions(): string[] {
  const lost = db
    .prepare(
      `SELECT w.flow_id, w.state, m.id AS movement_id, m.account_id, m.occurred_on, a.name, ABS(${MOVEMENT_CLP_LEG_SQL}) AS amount_clp
       FROM flow_withdrawal_answers w JOIN movements m ON m.flow_id = w.flow_id LEFT JOIN accounts a ON a.id = m.account_id
       WHERE w.state <> 'stands' ORDER BY m.id`
    )
    .all() as { flow_id: number; state: "taken_back" | "announced"; movement_id: number; account_id: number | null; occurred_on: string; name: string | null; amount_clp: number }[];
  const raised: string[] = [];
  const waiting = new Set<string>();
  for (const w of lost) {
    if (w.account_id == null) {
      forgetWithdrawalAnswer(w.flow_id);
      continue;
    }
    const key = `${WITHDRAWAL_ANSWER_KEY_PREFIX}${w.movement_id}`;
    waiting.add(key);
    if (w.state === "announced") continue;
    raiseConditionOnce(
      key,
      "What you said of a withdrawal was undone",
      `${w.name}, ${w.occurred_on}, $${Math.round(w.amount_clp)}: you had said which bank credits are its money, and the bank line of one of them was deleted, replaced or turned into a transfer. ` +
        `The whole answer was removed: the link to every credit, also to those whose lines did not change, and any category or parts filed on what was spent in cash. ` +
        `Say it again on /flows/deposits/reconciliation, or close this if there is nothing to say.`
    );
    db.prepare(`UPDATE flow_withdrawal_answers SET state = 'announced' WHERE flow_id = ?`).run(w.flow_id);
    raised.push(key);
  }
  for (const key of openAppMessageKeys(WITHDRAWAL_ANSWER_KEY_PREFIX)) if (!waiting.has(key)) resolveAppMessages(key);
  return raised;
}
