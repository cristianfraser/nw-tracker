import type { LoanPrepaymentSettleBody } from "nw-tracker-contracts/requests/mortgage";
import { parseNumberInput } from "../../format";

/** What the lender states after a prepayment: its balance and, when it says so, how the payment split. */
export const PREPAYMENT_SPLIT = ["capital", "interest", "charge"] as const;
export type PrepaymentFigure = "balance" | (typeof PREPAYMENT_SPLIT)[number];

export type PrepaymentSettlement =
  | { ok: true; body: Omit<LoanPrepaymentSettleBody, "purchase_key"> }
  /** A figure the prepayment needs was not typed. */
  | { ok: false; missing: "split" | "balance" }
  | { ok: false; message: string };

/**
 * The typed figures as the settlement the server takes: a split whole or not at all, and the balance
 * unless it is on file. `nothingNeeded`: a prepayment may be stated with neither.
 */
export function prepaymentSettlement(typed: Partial<Record<PrepaymentFigure, string>>, balanceOnFile: boolean, nothingNeeded = false): PrepaymentSettlement {
  const read: Partial<Record<PrepaymentFigure, number | null>> = {};
  for (const f of ["balance", ...PREPAYMENT_SPLIT] as const) {
    const parsed = parseNumberInput(typed[f] ?? "");
    if (!parsed.ok) return { ok: false, message: parsed.message };
    read[f] = parsed.value;
  }
  const { balance = null, capital, interest, charge } = read;
  const stated = PREPAYMENT_SPLIT.some((f) => read[f] != null);
  const split = capital != null && interest != null && charge != null ? { capital_pay: capital, interest_pay: interest, charge_pay: charge } : null;
  if (split == null && (stated || balanceOnFile)) return { ok: false, missing: "split" };
  if (!balanceOnFile && !nothingNeeded && balance == null) return { ok: false, missing: "balance" };
  return { ok: true, body: { balance_after_loan: balanceOnFile ? null : balance, split } };
}
