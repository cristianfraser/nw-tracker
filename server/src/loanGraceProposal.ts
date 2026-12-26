/**
 * What a loan's page proposes for the data of its grace, for a person to confirm or type over
 * (`PUT /api/accounts/:id/loan-fields`): nothing writes it by itself.
 *
 * - **Months of grace and numbering**, from the lender's own first number: a ledger opened when the loan was
 *   granted, whose first cuota is numbered N + 1, had N months of grace that the lender numbers when about
 *   that long passed before it: N - 1 months at least (the contract may be of the month before the ledger's
 *   first day), and never fewer than two, which any loan may take. One numbered 1 within two months had
 *   none. Anything else does not tell.
 * - **The amount charged on beyond the balance**, from what the lender charged: at the stated rate, a cuota's interest is worth
 *   some balance, and so is its minimum over the cuotas left; the balance the lender stated before the cuota is
 *   taken off. The first cuota is left out (a contract may take interest off it). There is a figure only when
 *   most cuotas give the same one: a lender that charges a month otherwise, or a wrong rate, gives none.
 *
 * The figures say what is charged on, never by themselves that it is owed: the page asks that with it
 * (`loan.outside_balance_owed`).
 *
 * {@link chargedOutsideBalance} is also what the stated amount is checked against (`loanFieldConditions.ts`).
 */
import type { LoanGraceProposalDto } from "nw-tracker-contracts/dto";
import { isDeptoPieCuota, type DeptoMortgageSheetRow } from "./deptoDividendosLedger.js";
import { currencySmallestCoin, roundToCurrency } from "./displayUnits.js";
import { InputError } from "./inputError.js";
import { monthlyRateOfAnnual } from "./loanRate.js";
import { cuotasLeft, firstPaidCuota, numericCuota, owedOutside } from "./loanSchedule.js";
import type { LoanTerms } from "./loanTerms.js";
import { median } from "./median.js";
import { annuityPayment, balanceUfBeforePayment } from "./mortgageScenarioPayments.js";
import { requireAt } from "./requireAt.js";

type GraceTerms = Pick<LoanTerms, "annual_rate" | "term_cuotas" | "grace_cuotas" | "first_cuota_number" | "charged_outside_balance">;

/** Fewer cuotas than this say nothing of a rule. */
const LEAST_CUOTAS = 3;
/** The share of the cuotas that has to agree. */
const AGREEING = 2 / 3;
/** How many coins a stated amount's rounding, and the day its rate is read on, move a figure by. */
const COINS_APART = 5;

const monthsApart = (from: string, to: string): number =>
  (Number(to.slice(0, 4)) - Number(from.slice(0, 4))) * 12 + Number(to.slice(5, 7)) - Number(from.slice(5, 7));

function firstLedgerCuota(ledger: readonly DeptoMortgageSheetRow[]): { number: number; paidOn: string } | null {
  const [first] = ledger
    .flatMap((r) => {
      const number = numericCuota(r.cuota);
      return number == null ? [] : [{ number, paidOn: r.occurred_on }];
    })
    .sort((a, b) => a.number - b.number);
  return first ?? null;
}

function proposedGrace(ledger: readonly DeptoMortgageSheetRow[], grantedOn: string | null): LoanGraceProposalDto["grace"] {
  const opening = ledger[0];
  const first = firstLedgerCuota(ledger);
  if (!opening || !isDeptoPieCuota(opening.cuota) || first == null) return null;
  if (grantedOn != null && monthsApart(grantedOn, opening.occurred_on) > 0) return null;
  const waited = monthsApart(opening.occurred_on, first.paidOn);
  if (first.number === 1) return waited <= 2 ? { cuotas: 0, first_cuota_number: 1 } : null;
  return waited >= Math.max(2, first.number - 2) ? { cuotas: first.number - 1, first_cuota_number: first.number } : null;
}

/** How far two of these figures can be apart by rounding alone, in the loan's currency. */
function roundingApart(ledger: readonly DeptoMortgageSheetRow[], monthlyRate: number): number {
  const last = ledger[ledger.length - 1];
  if (!last || last.uf_clp_day == null) return 0;
  return (COINS_APART * (currencySmallestCoin(last.loan_currency) + currencySmallestCoin(last.payment_currency) / last.uf_clp_day)) / monthlyRate;
}

/**
 * The amount beyond the stated balance the lender's cuotas were charged on, how many cuotas say so, and how far
 * a stated amount can be from it; null while the rate is not stated and when the cuotas do not agree.
 */
export function chargedOutsideBalance(ledger: readonly DeptoMortgageSheetRow[], terms: GraceTerms): { amount: number; cuotas: number; tolerance: number } | null {
  if (terms.annual_rate == null || terms.annual_rate === 0) return null;
  const rate = monthlyRateOfAnnual(terms.annual_rate);
  const first = firstLedgerCuota(ledger);
  const perCuota = ledger.flatMap((r) => {
    const number = numericCuota(r.cuota);
    const before = balanceUfBeforePayment(r);
    if (number == null || number === first?.number || before == null) return [];
    const figures: number[] = [];
    if (r.interes_uf != null) figures.push(r.interes_uf / rate - before);
    const left = cuotasLeft(terms, number);
    if (r.min_uf != null && r.total_seguros_uf != null && left != null && left > 0) {
      figures.push((r.min_uf - r.total_seguros_uf) / annuityPayment(1, rate, left) - before);
    }
    return figures.length > 0 ? [figures] : [];
  });
  if (perCuota.length < LEAST_CUOTAS) return null;
  const tolerance = roundingApart(ledger, rate);
  const middle = median(perCuota.flat());
  const agreeing = perCuota.filter((figures) => figures.every((f) => Math.abs(f - middle) <= tolerance));
  if (agreeing.length < perCuota.length * AGREEING) return null;
  const amount = median(agreeing.flat());
  if (amount < -tolerance) return null;
  const currency = ledger[0]!.loan_currency;
  return { amount: amount <= tolerance ? 0 : roundToCurrency(amount, currency), cuotas: agreeing.length, tolerance };
}

/** The proposal for what nobody stated yet, and the question of whether a stated amount is owed; null when all is stated and when nothing can be proposed. */
export function graceProposal(ledger: readonly DeptoMortgageSheetRow[], terms: GraceTerms & Pick<LoanTerms, "outside_balance_owed">, grantedOn: string | null): LoanGraceProposalDto | null {
  const grace = firstPaidCuota(terms) == null ? proposedGrace(ledger, grantedOn) : null;
  const numbered = grace == null ? terms : { ...terms, grace_cuotas: grace.cuotas, first_cuota_number: grace.first_cuota_number };
  const outside = terms.charged_outside_balance == null ? chargedOutsideBalance(ledger, numbered) : null;
  const asked = owedOutside(terms) == null ? terms.charged_outside_balance : null;
  if (grace == null && outside == null && asked == null) return null;
  const currency = requireAt(ledger, 0, "the ledger's opening").loan_currency;
  return {
    grace,
    outside_balance: outside && { amount: { value: outside.amount, currency }, cuotas: outside.cuotas },
    owed_question: asked == null ? null : { value: asked, currency },
  };
}

/** Refuses months of grace and a first number that cannot be true together, of the loan's term, or of the cuotas on file. */
export function requireGraceFits(terms: Pick<LoanTerms, "grace_cuotas" | "first_cuota_number" | "term_cuotas">, ledger: readonly DeptoMortgageSheetRow[]): void {
  const { grace_cuotas: grace, first_cuota_number: first, term_cuotas: term } = terms;
  if (grace == null || first == null) return;
  if (term != null && grace >= term) throw new InputError(`${grace} months of grace leave no cuota in a term of ${term}`);
  if (first !== 1 && first !== grace + 1) {
    throw new InputError(`after ${grace} months of grace the first cuota is number 1, or ${grace + 1} when the lender numbers those months: not ${first}`);
  }
  const onFile = firstLedgerCuota(ledger);
  if (onFile != null && onFile.number < first) throw new InputError(`cuota ${onFile.number} is on file, so the first one cannot be number ${first}`);
}
