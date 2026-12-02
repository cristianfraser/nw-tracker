import {
  NET_WORTH_CAPITAL_RETURN_MAX_DAY_GAP,
  ledgerCapitalReturnMatchesTiming,
  netWorthCapitalLedgerOutflowPairKey,
} from "./flowsCheckingGastos.js";
import {
  type DepositMatchCandidate,
} from "./checkingCartolaLoaders.js";
import { loadBudaBufferAccountId, loadCryptoCoinAccountIdsFundedByBuda } from "./budaAccounts.js";

export { loadBudaBufferAccountId, loadCryptoCoinAccountIdsFundedByBuda };

/**
 * Checking inflow that is a Buda buffer withdrawal (retiro) returning to checking. Buda pays out
 * under its commercial names — "BUDA COM SPA" today, "SURBTC SPA" historically (Buda's old brand).
 * These wires don't match the Fintual-incoming-wire shape (`\d{6,} Transf.`), so the generic
 * capital-return matcher never recognises them; this dedicated predicate does.
 */
const BUDA_CHECKING_WITHDRAWAL_RE = /\b(?:BUDA\s+COM|SURBTC)\b/i;

export function checkingCreditLooksLikeBudaRetiro(description: string): boolean {
  return BUDA_CHECKING_WITHDRAWAL_RE.test(description.trim());
}

/**
 * Pairs a checking inflow that looks like a Buda retiro with a Buda buffer retiro outflow of the same
 * amount within the capital-return window (retiro leaves Buda, then arrives in checking). Consuming
 * the outflow key keeps the income filter and the deposits reconciliation consistent — the retiro is
 * excluded from income and marked as a linked redemption. Scoped to the Buda buffer account so it
 * never claims another account's retiro.
 */
export function checkingCreditMatchesBudaRetiro(
  credit: { occurred_on: string; amount_clp: number; description: string },
  ledgerOutflows: readonly DepositMatchCandidate[],
  opts: {
    budaAccountId: number;
    maxDayGap?: number;
    consumedLedgerOutflowKeys?: Set<string>;
  }
): boolean {
  if (!checkingCreditLooksLikeBudaRetiro(credit.description)) return false;
  const want = Math.round(credit.amount_clp);
  if (want <= 0) return false;
  const maxDayGap = opts.maxDayGap ?? NET_WORTH_CAPITAL_RETURN_MAX_DAY_GAP;
  for (const outflow of ledgerOutflows) {
    if (outflow.account_id !== opts.budaAccountId) continue;
    if (Math.round(outflow.amount_clp) !== want) continue;
    const key = netWorthCapitalLedgerOutflowPairKey(outflow);
    if (opts.consumedLedgerOutflowKeys?.has(key)) continue;
    if (
      !ledgerCapitalReturnMatchesTiming(
        credit.occurred_on,
        outflow.occurred_on,
        outflow.category_slug,
        maxDayGap
      )
    ) {
      continue;
    }
    opts.consumedLedgerOutflowKeys?.add(key);
    return true;
  }
  return false;
}
