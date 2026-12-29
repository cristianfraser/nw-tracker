/**
 * The one place that says what a loan's interest and cuotas are worked out on, how many cuotas are left,
 * and what is owed. The minimum, the term columns, both projections, the proposal of a new agreed payment,
 * the usual pace and the reference interest all read it. Every function is null while a person still has
 * to state what it needs (`loanTerms.ts`): nothing stands in for a missing answer.
 *
 * - **Numbering.** The ledger keeps the lender's own cuota numbers. A lender may number the months of grace
 *   (the first cuota that pays is grace + 1) or start at 1 after them; the loan states which
 *   (`loan.first_cuota_number`) and the month of the term a cuota falls in follows from it.
 * - **Base.** A lender may charge on more than the balance it states (`loan.charged_outside_balance`): interest
 *   accrued before the schedule began that the contract takes off the first cuota, for one. Cuotas and
 *   prepayments lower the stated balance alone, so the amount beyond it stays the same.
 * - **Owed.** Being charged on is not being owed: whether that amount is debt is its own answer
 *   (`loan.outside_balance_owed`), and until a person gives it the debt is the lender's balance. When it is, it
 *   is from the loan's first cuota on. Before it the stated balance is the whole debt: the first cuota is charged
 *   less than its interest, credited as a full one, and the rest stays owed. Once the lender states nothing
 *   owed, nothing is.
 */
import { currencySmallestCoin, roundToCurrency } from "./displayUnits.js";
import type { LoanTerms } from "./loanTerms.js";

/** Two balances of the lender agree within its own rounding of the capital, in the loan's currency. */
export const BALANCE_TOLERANCE = 0.01;

type Numbering = Pick<LoanTerms, "grace_cuotas" | "first_cuota_number">;
type OutsideTerms = Pick<LoanTerms, "charged_outside_balance" | "outside_balance_owed">;

/** The number of the first cuota that pays: 1 with no months of grace, else what the loan states. */
export function firstPaidCuota(terms: Numbering): number | null {
  if (terms.grace_cuotas == null) return null;
  return terms.grace_cuotas === 0 ? 1 : terms.first_cuota_number;
}

/** The number of the term's last cuota. */
export function lastCuotaNumber(terms: Numbering & Pick<LoanTerms, "term_cuotas">): number | null {
  const first = firstPaidCuota(terms);
  if (first == null || terms.grace_cuotas == null || terms.term_cuotas == null) return null;
  return first + terms.term_cuotas - terms.grace_cuotas - 1;
}

/** How many cuotas are left with cuota `number`, itself included, until the term's last; none or less past it. */
export function cuotasLeft(terms: Numbering & Pick<LoanTerms, "term_cuotas">, number: number): number | null {
  const last = lastCuotaNumber(terms);
  return last == null ? null : last - number + 1;
}

/** What interest and cuotas are worked out on when the lender states `balance`. */
export function chargedBase(balance: number, terms: Pick<LoanTerms, "charged_outside_balance">): number | null {
  return terms.charged_outside_balance == null ? null : balance + terms.charged_outside_balance;
}

/** How much of what is charged on beyond the stated balance is debt; null while nobody said how much there is, or whether it is owed. */
export function owedOutside(terms: OutsideTerms): number | null {
  if (terms.charged_outside_balance == null || terms.charged_outside_balance === 0) return terms.charged_outside_balance;
  if (terms.outside_balance_owed == null) return null;
  return terms.outside_balance_owed === "owed" ? terms.charged_outside_balance : 0;
}

/** What is charged on beyond the stated balance and no payment has to pay off, once somebody said it is not owed. */
export function interestOnlyOutside(terms: OutsideTerms): number {
  return terms.outside_balance_owed === "not_owed" ? (terms.charged_outside_balance ?? 0) : 0;
}

/** Whether a balance is none: the loan currency's smallest coin or less is the rounding of the last payment's parts. */
export function isPaidOffBalance(balance: number, loanCurrency: string): boolean {
  return balance <= currencySmallestCoin(loanCurrency);
}

/** Installment number of a regular cuota, or null for `pie` / `prepago …` labels. */
export function numericCuota(cuota: string): number | null {
  const n = parseInt(String(cuota).trim(), 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

type BalanceRow = { cuota: string; credito_restante_uf: number | null; loan_currency: string };

/**
 * What is owed after each row of a ledger in payment order. A ledger opened after the loan's first cuota
 * owes the amount outside the balance from its first row. Until a person says
 * it is owed the lender's balance is all there is to show.
 */
export function owedAfterRows(rows: readonly BalanceRow[], terms: Numbering & OutsideTerms): (number | null)[] {
  const outside = owedOutside(terms) ?? 0;
  const first = firstPaidCuota(terms);
  const lowest = Math.min(...rows.flatMap((r) => numericCuota(r.cuota) ?? []));
  let started = first != null && Number.isFinite(lowest) && lowest > first;
  return rows.map((r) => {
    started ||= numericCuota(r.cuota) != null;
    const stated = r.credito_restante_uf;
    if (stated == null || !started || isPaidOffBalance(stated, r.loan_currency)) return stated;
    return roundToCurrency(stated + outside, r.loan_currency);
  });
}
