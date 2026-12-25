/**
 * `loan-capital-to-confirm:<loan>`: bank debits fit a down payment or a prepayment of a loan, and
 * something in the fit is assumed (`loanCapitalPayments.ts`), so none is linked until a person
 * confirms it on the loan's page. One per loan, raised while a suggestion stands; the first sync
 * that finds none left resolves it.
 */
import { accountProfile } from "./accountProfile.js";
import { openAppMessageKeys, raiseConditionOnce, resolveAppMessages } from "./appMessages.js";
import type { CapitalPlan } from "./loanCapitalPayments.js";

const KEY_PREFIX = "loan-capital-to-confirm:";

export function loanCapitalConditionKey(loanAccountId: number): string {
  return `${KEY_PREFIX}${loanAccountId}`;
}

/** Writes only on a change of state: the sync that calls it runs on every build of the expense lines. */
export function settleLoanCapitalConditions(plan: CapitalPlan): void {
  const loans = new Set([...plan.suggested.map((f) => f.row.loanAccountId), ...plan.simulated.map((f) => f.loanAccountId)]);
  for (const loan of loans) {
    raiseConditionOnce(
      loanCapitalConditionKey(loan),
      `Mortgage payments to confirm: ${accountProfile(loan).name}`,
      `Bank debits fit a down payment or a prepayment of this loan, with a bank fee or a choice nobody confirmed yet, so none is linked. ` +
        `On the loan's page, under its bank payments, confirm the ones that paid it or mark them as «not this payment».`
    );
  }
  for (const key of openAppMessageKeys(KEY_PREFIX)) {
    if (![...loans].some((loan) => loanCapitalConditionKey(loan) === key)) resolveAppMessages(key);
  }
}
