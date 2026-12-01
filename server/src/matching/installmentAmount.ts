/**
 * The two comparisons every installment matcher shares: whether two purchase amounts agree, and
 * whether two merchant names are the same installment merchant. A one-shot line, a cuota line and
 * a plan's total line are all asked these questions, and must get the same answer.
 */
import { merchantStemForInstallmentDedupe } from "../ccInstallmentLineDedupe.js";
import { pesoScaledCardThreshold } from "../cards/planScale.js";
import { printedCuotaFitsPlan, type CcCuotaSplitRule } from "../cards/cuotaSplit.js";
import { currencyMinorDigits, roundToCurrency } from "../displayUnits.js";

/**
 * Two purchase amounts in `currency` agree to 2 % (rounded to its coin), at least the plan
 * tolerance of 500 pesos (`pesoScaledCardThreshold`: 0,50 of a dollar or a euro): statement and listing round
 * differently.
 *
 * This band stays (2026-11-30): it compares a bank listing's amount with a statement's, and the
 * evidence to size it is gone — a listing line the statement supersedes is deleted, so no stored
 * pair shows how far the two ever differ. To tighten it, keep both amounts of each superseded pair
 * (e.g. on the restated row's history evidence, `flowEvidence.ts`) for a few closes and measure.
 */
export function purchaseAmountsMatch(a: number, b: number, currency: string): boolean {
  if (!Number.isFinite(a) || !Number.isFinite(b) || a <= 0 || b <= 0) return false;
  const tol = Math.max(pesoScaledCardThreshold(500, currency), roundToCurrency(0.02 * Math.max(a, b), currency));
  return Math.abs(a - b) <= tol;
}

/**
 * Whether `amount` is a plan's full principal (`total`) or one cuota of it, all in `currency`. The
 * bank's site lists a purchase at its total when bought and later as the per-cuota charge that will
 * post, so a line of either size belongs to the plan. The principal agrees within the listing band
 * ({@link purchaseAmountsMatch}); a cuota is one of the plan's cuotas to the coin
 * (`printedCuotaFitsPlan`): a cuota the statements printed for it (`printedCuotas`: an interest
 * plan's, or one split from a principal a coin off the stored total), else one the issuer's split of
 * the total gives (`split`; either split when the issuer's is not evidenced) — a plan no statement has
 * printed yet is matched by its split alone.
 */
export function amountIsPrincipalOrOneCuota(
  total: number,
  cuotas: number | null | undefined,
  amount: number,
  currency: string,
  split: CcCuotaSplitRule,
  printedCuotas: readonly number[]
): boolean {
  if (purchaseAmountsMatch(total, amount, currency)) return true;
  if (cuotas && cuotas > 1 && Number.isFinite(total) && total > 0 && Number.isFinite(amount) && amount > 0) {
    return printedCuotaFitsPlan({ total, cuotas, split, printedCuotas }, amount, currencyMinorDigits(currency));
  }
  return false;
}

/** Whether two merchant names have the same installment stem (one may extend the other). */
export function installmentMerchantStemsMatch(a: string | null | undefined, b: string | null | undefined): boolean {
  const sa = merchantStemForInstallmentDedupe(a);
  const sb = merchantStemForInstallmentDedupe(b);
  if (!sa || !sb) return false;
  const ua = sa.toUpperCase();
  const ub = sb.toUpperCase();
  return ua === ub || ua.startsWith(ub) || ub.startsWith(ua);
}
