/**
 * The deposits a person said a debit funded (a `funded_deposit` link made by hand), and the undo of one. Not among them:
 * a loan's down payment or prepayment, taken back on the loan's page (`unlinkLoanCapitalDebit`), and a withdrawal's bank
 * credit, an answer of the deposits reconciliation (`undoCapitalReturn`).
 */
import { db } from "./db.js";
import { appFiledCategorySql } from "./ccExpenseCategories.js";
import { claimDebit } from "./flows/debitClaims.js";
import { movementFlowId } from "./flows/flowIdentity.js";
import { WHOLE_FLOW_PIECE } from "./flows/flowKeyedAssignments.js";
import { handReturnLinks } from "./handReturnLinks.js";
import { InputError } from "./inputError.js";
import { MOVEMENT_CLP_LEG_SQL } from "./movementAmounts.js";
import { movementWrite } from "./movementWrites.js";

export type HandDepositLink = { debit_movement_id: number; deposit_movement_id: number };

export function handDepositLinks(): HandDepositLink[] {
  const returns = new Set(handReturnLinks().map((l) => l.withdrawal_movement_id));
  const rows = db
    .prepare(
      `SELECT o.id AS debit_movement_id, c.id AS deposit_movement_id FROM flow_links l
       JOIN movements o ON o.flow_id = l.flow_id AND o.account_id IS NOT NULL
       JOIN movements c ON c.flow_id = l.counterpart_flow_id AND c.account_id IS NOT NULL
       WHERE l.kind = 'funded_deposit' AND l.link_source = 'manual' AND l.depto_cuota IS NULL ORDER BY o.id, c.id`
    )
    .all() as HandDepositLink[];
  return rows.filter((r) => !returns.has(r.debit_movement_id));
}

/** Links a debit whole to the deposit a person says it paid. */
export function linkDebitByHand(debitId: number, depositId: number): void {
  const pesosOf = db.prepare(`SELECT account_id, ABS(${MOVEMENT_CLP_LEG_SQL}) AS pesos FROM movements WHERE id = ?`);
  const debit = pesosOf.get(debitId) as { account_id: number; pesos: number };
  const paymentClp = Math.round(debit.pesos);
  const [flowId, counterpartFlowId] = [movementFlowId(debitId), movementFlowId(depositId)];
  // What the app filed by itself is no answer beside this one.
  db.prepare(`DELETE FROM flow_categories WHERE flow_id = ? AND ${appFiledCategorySql()}`).run(flowId);
  claimDebit({ flowId, portion: "gastos", pieceSeq: WHOLE_FLOW_PIECE, counterpartFlowId, paymentClp, source: "manual" });
  db.prepare(
    `INSERT INTO flow_links (flow_id, kind, counterpart_flow_id, account_id, payment_clp, amortization_clp, link_source)
     VALUES (?, 'funded_deposit', ?, ?, ?, ?, 'manual')`
  ).run(flowId, counterpartFlowId, debit.account_id, paymentClp, paymentClp);
}

/** Takes one back: both rows can be matched again, by the app too. The debit keeps its category. */
export function unlinkHandDeposit(link: HandDepositLink): HandDepositLink {
  return db.transaction(() =>
    movementWrite(() => {
      const { debit_movement_id: debit, deposit_movement_id: deposit } = link;
      if (!handDepositLinks().some((l) => l.debit_movement_id === debit && l.deposit_movement_id === deposit)) {
        throw new InputError(`movement ${debit} is not linked by hand to deposit ${deposit}`, 409);
      }
      db.prepare(`DELETE FROM flow_links WHERE kind = 'funded_deposit' AND link_source = 'manual' AND flow_id = ? AND counterpart_flow_id = ?`).run(
        movementFlowId(debit),
        movementFlowId(deposit)
      );
      return link;
    })
  )();
}
