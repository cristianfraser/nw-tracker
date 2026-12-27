/**
 * Bank lines that name an own account while nothing on file is their other side. Read only: for the deposits
 * reconciliation page and the nightly `own-transfer:<account>` condition. Such a credit counts as income and such a
 * debit as spending, though the money never left the owner.
 *
 * What a line names is `mirrorCounterparts.ts`'s reading. A line is answered, and left out, when
 *  - it became a transfer (it is then no line of one account), or a link or the income filter says what it is;
 *  - a person classified it: a credit's income mark or refund, a debit's category or split. The category «internal
 *    transfer» is no answer: the category rules write it by themselves, and it says what the line already prints.
 */
import { accountKindSlugForAccountId } from "./accountBucket.js";
import { listCheckingMovements } from "./checkingCartolaLoaders.js";
import { CHECKING_INTERNAL_TRANSFER_CC_EXPENSE_SLUG, DEPOSITS_CC_EXPENSE_SLUG } from "./ccExpenseCategories.js";
import { db } from "./db.js";
import { loadCapitalReturnClaims } from "./flowsCheckingInflows.js";
import { bankPrintedText, counterpartReader } from "./mirrorCounterparts.js";
import { listMovementBalanceCashAccountIds } from "./movementBalanceCashAccounts.js";
import { unpairedTermDeposits } from "./termDepositPairs.js";

export type OneSidedOwnTransfer = {
  movement_id: number;
  account_id: number;
  occurred_on: string;
  /** Signed for the account. */
  amount_clp: number;
  /** The own accounts the other side may be on; none when the app does not hold the account named. */
  others: number[];
};

/** Slugs the category rules write on a transfer by themselves, or that say nothing: filed on a debit, no answer. */
const NO_ANSWER_SLUGS = ["unclassified", DEPOSITS_CC_EXPENSE_SLUG, CHECKING_INTERNAL_TRANSFER_CC_EXPENSE_SLUG];

/** The movements a link, a payslip or a person explains. */
function answeredMovements(): Set<number> {
  return new Set(
    db
      .prepare(
        `SELECT m.id FROM movements m WHERE m.account_id IS NOT NULL AND (
           EXISTS (SELECT 1 FROM flow_links l WHERE l.kind = 'funded_deposit' AND m.flow_id IN (l.flow_id, l.counterpart_flow_id))
           OR EXISTS (SELECT 1 FROM payroll_work_earnings p WHERE p.movement_id = m.id)
           OR EXISTS (SELECT 1 FROM flow_refunds r WHERE r.flow_id = m.flow_id)
           OR EXISTS (SELECT 1 FROM flow_income_overrides o WHERE o.flow_id = m.flow_id AND (o.is_excluded = 1 OR o.force_include = 1 OR o.income_kind IS NOT NULL))
           OR EXISTS (SELECT 1 FROM flow_parts p WHERE p.flow_id = m.flow_id AND p.kind = 'piece')
           OR EXISTS (SELECT 1 FROM flow_categories a JOIN cc_expense_categories c ON c.id = a.category_id
                      WHERE a.flow_id = m.flow_id AND c.slug NOT IN (${NO_ANSWER_SLUGS.map(() => "?").join(", ")})))`
      )
      .pluck()
      .all(...NO_ANSWER_SLUGS) as number[]
  );
}

/** `claimed`: the credits the income filter knows are a withdrawal's, when the caller has read them. */
export function oneSidedOwnTransfers(claimed: ReadonlyMap<number, unknown> = loadCapitalReturnClaims().byCredit): OneSidedOwnTransfer[] {
  const reader = counterpartReader(accountKindSlugForAccountId);
  const answered = answeredMovements();
  const deposits = unpairedTermDeposits().filter((l) => !answered.has(l.movement_id));
  const named = listMovementBalanceCashAccountIds().flatMap((account_id) =>
    (["in", "out"] as const).flatMap((side) =>
      listCheckingMovements(account_id, side).flatMap(({ id, occurred_on, amount_clp }): OneSidedOwnTransfer[] => {
        if (answered.has(id) || claimed.has(id)) return [];
        const others = reader.ownAccountNamed({ movement_id: id, account_id, side, printed: bankPrintedText(id) });
        return others == null ? [] : [{ movement_id: id, account_id, occurred_on, amount_clp, others }];
      })
    )
  );
  return [...named, ...deposits];
}
