/**
 * A loan's usual pace and the cuotas it pays along it, in the loan's currency: the mortgage page's
 * usual payment (`deptoProjection`, `deptoGlance.ts`) and «Upcoming»'s mortgage cuotas
 * (`upcomingPayments.ts`) read the same numbers from here.
 *
 * - **Usual pace:** the median amortization (scheduled + extra) of the last `USUAL_PACE_CUOTAS`
 *   regular cuotas — an odd count, so it is a cuota actually paid.
 * - **Rate:** the loan's own monthly rate (`loanMonthlyRate`). **Insurance:** the last regular
 *   cuota's.
 * - **Cuota k along the pace path:** amortization a = min(pace, balance before it); payment =
 *   a + balance before it × rate + insurance; the balance then drops by a. The interest's balance is the one the
 *   lender charges on (`chargedBase`), so with nobody's word on what it charges on beyond the stated one there is no pace.
 */
import type { DeptoMortgageSheetRow as MortgageLedgerRowDto } from "nw-tracker-contracts/dto";
import { isDeptoPieCuota, isDeptoPrepagoCuota } from "./deptoDividendosLedger.js";
import { median } from "./median.js";
import { chargedBase, interestOnlyOutside } from "./loanSchedule.js";
import type { LoanTerms } from "./loanTerms.js";
import { loanMonthlyRate } from "./mortgageLoanRate.js";

/** How many regular cuotas the usual pace looks back over (odd: the median is a cuota paid). */
export const USUAL_PACE_CUOTAS = 5;

export type MortgageUsualPace = {
  /** Median amortization of the last regular cuotas, loan currency. */
  pace_loan: number;
  monthly_rate: number;
  /** The last regular cuota's insurance, loan currency. */
  insurance_loan: number;
  /** What the next cuota is charged on (the ledger's last balance and the amount beyond it), loan currency. */
  balance_loan: number;
  /** The part of it no payment pays off (`interestOnlyOutside`). */
  interest_only_loan: number;
  /** The last regular cuota. */
  last_cuota: MortgageLedgerRowDto;
};

function requireNumber(v: number | null | undefined, what: string): number {
  if (v == null || !Number.isFinite(v)) throw new Error(`mortgage usual pace: ${what} is missing`);
  return v;
}

/** The loan's usual pace from its ledger (pie first); null while it has no regular cuota or what its lender charges on is not stated. */
export function mortgageUsualPace(ledger: readonly MortgageLedgerRowDto[], terms: Pick<LoanTerms, "charged_outside_balance" | "outside_balance_owed">): MortgageUsualPace | null {
  if (!ledger[0] || !isDeptoPieCuota(ledger[0].cuota)) throw new Error("mortgage usual pace: the ledger does not open with the pie");
  const loanRows = ledger.slice(1);
  const regular = loanRows.filter((r) => !isDeptoPrepagoCuota(r.cuota));
  if (regular.length === 0) return null;
  const rate = loanMonthlyRate(ledger, terms);
  const balance = chargedBase(requireNumber(loanRows[loanRows.length - 1]!.credito_restante_loan, "today's balance"), terms);
  if (rate == null || balance == null) return null;
  const lastCuota = regular[regular.length - 1]!;
  return {
    pace_loan: median(
      regular.slice(-USUAL_PACE_CUOTAS).map((r) => requireNumber(r.amortizacion_total_loan, `cuota ${r.cuota}'s amortization`))
    ),
    monthly_rate: rate,
    insurance_loan: requireNumber(lastCuota.total_seguros_loan, `cuota ${lastCuota.cuota}'s insurance`),
    balance_loan: balance,
    interest_only_loan: interestOnlyOutside(terms),
    last_cuota: lastCuota,
  };
}

/**
 * The usual pace for «Upcoming», which must list a loan whatever its ledger looks like: null
 * (the list shows the minimum) where the mortgage page's projection has none or would throw — a
 * ledger that does not open with the pie, no regular cuota, a recent cuota without its
 * amortization or insurance, or a pace that pays nothing down (a grace period).
 */
export function mortgageUsualPaceForUpcoming(ledger: readonly MortgageLedgerRowDto[], terms: Pick<LoanTerms, "charged_outside_balance" | "outside_balance_owed">): MortgageUsualPace | null {
  if (!ledger[0] || !isDeptoPieCuota(ledger[0].cuota)) return null;
  const loanRows = ledger.slice(1);
  const regular = loanRows.filter((r) => !isDeptoPrepagoCuota(r.cuota));
  const last = regular[regular.length - 1];
  if (!last) return null;
  const finite = (v: number | null | undefined) => v != null && Number.isFinite(v);
  if (!regular.slice(-USUAL_PACE_CUOTAS).every((r) => finite(r.amortizacion_total_loan))) return null;
  if (!finite(last.total_seguros_loan) || !finite(loanRows[loanRows.length - 1]!.credito_restante_loan)) return null;
  const pace = mortgageUsualPace(ledger, terms);
  return pace != null && pace.pace_loan > 0 ? pace : null;
}

/**
 * The next `count` cuotas' payments along the usual pace path, loan currency (fewer once the
 * balance is paid off): the first is the mortgage page's usual payment.
 */
export function usualPacePaymentsLoan(p: MortgageUsualPace, count: number): number[] {
  if (!(p.pace_loan > 0)) throw new Error(`mortgage usual pace: pace ${p.pace_loan} pays nothing down`);
  const out: number[] = [];
  let balance = p.balance_loan - p.interest_only_loan;
  while (out.length < count && balance > 1e-9) {
    const amortization = Math.min(p.pace_loan, balance);
    out.push(amortization + (balance + p.interest_only_loan) * p.monthly_rate + p.insurance_loan);
    balance -= amortization;
  }
  return out;
}
