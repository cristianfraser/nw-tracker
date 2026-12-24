/**
 * `mortgage-cuota-ambiguous:<loan>:<cuota>`: several bank lines fit one cuota of a loan equally, so
 * the link sync pairs it with none (`planMortgageCuotaPairs`, `expenseDepositLinks.ts`). Until a
 * person says which line paid it, that cuota's bank line stays a whole expense: the split into
 * amortization and carrying cost needs the pair. Raised once while it stands, and resolved by the
 * first sync that no longer finds it: a tie or a «not a payment» on the loan's page left one
 * candidate, or the cuota or a line is gone.
 */
import { openAppMessageKeys, raiseConditionOnce, resolveAppMessages } from "./appMessages.js";
import { accountProfile } from "./accountProfile.js";

const KEY_PREFIX = "mortgage-cuota-ambiguous:";

export function mortgageCuotaAmbiguousConditionKey(loanAccountId: number, cuota: string): string {
  return `${KEY_PREFIX}${loanAccountId}:${cuota}`;
}

export function mortgageCuotaAmbiguousTitle(loanName: string, cuota: string): string {
  return `Mortgage payment to pick: ${loanName}, cuota ${cuota}`;
}

/**
 * Raises the condition of every cuota in `ambiguous` and resolves every open one not in it. Writes
 * only on a change of state: the sync that calls it runs on every build of the expense lines.
 */
export function settleAmbiguousMortgageCuotaConditions(
  ambiguous: readonly { loan_account_id: number; cuota: string; occurred_on: string; lines: readonly { purchase_key: string }[] }[]
): void {
  const standing = new Set<string>();
  for (const a of ambiguous) {
    const key = mortgageCuotaAmbiguousConditionKey(a.loan_account_id, a.cuota);
    standing.add(key);
    const loanName = accountProfile(a.loan_account_id).name;
    raiseConditionOnce(
      key,
      mortgageCuotaAmbiguousTitle(loanName, a.cuota),
      `${a.lines.length} bank lines fit cuota ${a.cuota} of ${a.occurred_on} equally, so none is paired with it and each counts as a whole expense. ` +
        `On the loan's page, under its bank payments, mark the ones that did not pay it as «not a payment» (or tie the one that did).`
    );
  }
  for (const key of openAppMessageKeys(KEY_PREFIX)) {
    if (!standing.has(key)) resolveAppMessages(key);
  }
}
