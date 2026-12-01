/**
 * The two comparisons every installment matcher shares: whether two purchase amounts agree, and
 * whether two merchant names are the same installment merchant. A one-shot line, a cuota line and
 * a plan's total line are all asked these questions, and must get the same answer.
 */
import { merchantStemForInstallmentDedupe } from "../ccInstallmentLineDedupe.js";
import { pesoScaledCardThreshold } from "../cards/planScale.js";
import { roundToCurrency } from "../displayUnits.js";

/**
 * Two purchase amounts in `currency` agree to 2 % (rounded to its coin), at least the plan
 * tolerance of 500 pesos (`pesoScaledCardThreshold`: 0,50 of a dollar or a euro): statement and listing round
 * differently.
 */
export function purchaseAmountsMatch(a: number, b: number, currency: string): boolean {
  if (!Number.isFinite(a) || !Number.isFinite(b) || a <= 0 || b <= 0) return false;
  const tol = Math.max(pesoScaledCardThreshold(500, currency), roundToCurrency(0.02 * Math.max(a, b), currency));
  return Math.abs(a - b) <= tol;
}

/**
 * Whether `amount` is a plan's full principal (`total`) or one cuota of it, all in `currency`. The
 * bank's site lists a purchase at its total when bought and later as the per-cuota charge that will
 * post, so a line of either size belongs to the plan.
 */
export function amountIsPrincipalOrOneCuota(
  total: number,
  cuotas: number | null | undefined,
  amount: number,
  currency: string
): boolean {
  if (purchaseAmountsMatch(total, amount, currency)) return true;
  if (cuotas && cuotas > 1 && Number.isFinite(total) && total > 0) {
    return purchaseAmountsMatch(roundToCurrency(total / cuotas, currency), amount, currency);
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
