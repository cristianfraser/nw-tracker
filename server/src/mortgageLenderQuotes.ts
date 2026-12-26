/**
 * The mortgage lender's stored quotes (`mortgage_lender_quotes`, migration 308, written by
 * `mortgageLenderStatementApply.ts`) and the lookups the readers and the run scheduler share: the
 * latest quote of a cuota, what the scheduler asks before a MetLife read.
 */
import { chileWallClockAt } from "./chileDate.js";
import { db } from "./db.js";
import type { DeptoMortgageSheetRow } from "./deptoDividendosLedger.js";
import { deptoLedgerForLoan } from "./deptoLedgerFromMovements.js";
import type { MetlifeQuoteDays } from "./ingestRunPolicy.js";
import { lastPrepaymentOn } from "./loanAgreedPayment.js";
import { loanAccountIdForLenderOptional, loansOfLender } from "./loanLenderCredits.js";
import { loanTerms } from "./loanTerms.js";
import { mortgageCuotaWindow } from "./mortgageCuotaDay.js";
import { numericCuota } from "./mortgagePaymentCompute.js";
import { isLoanPaidOff, lastLedgerCuotaScheduleMonth, type MortgageCuotaQuote, type ScheduleTerms } from "./mortgageScenarioPayments.js";
import { waitingLenderReadings } from "./mortgageWaitingReadings.js";
import { sourceStatedOn, sourceSwitchedOff } from "./sourceSwitches.js";

export type StoredLenderQuote = {
  id: number;
  lender: string;
  credit_number: string;
  loan_account_id: number;
  cuota: number;
  due_on: string;
  fee_uf: number;
  fee_pesos: number;
  min_uf: number;
  min_pesos: number;
  max_uf: number;
  max_pesos: number;
  amortization_pesos: number;
  interest_pesos: number;
  default_interest_pesos: number;
  collection_fee_pesos: number;
  insurance_fire_uf: number | null;
  insurance_life_uf: number | null;
  insurance_other_uf: number | null;
  read_at: string;
  first_seen_at: string;
};

/** The latest stored quote of cuota `cuota` on loan `loanAccountId`, or null. */
export function mortgageLenderQuoteForCuota(loanAccountId: number, cuota: number): StoredLenderQuote | null {
  return (
    (db
      .prepare(`SELECT * FROM mortgage_lender_quotes WHERE loan_account_id = ? AND cuota = ? ORDER BY read_at DESC, id DESC LIMIT 1`)
      .get(loanAccountId, cuota) as StoredLenderQuote | undefined) ?? null
  );
}

/**
 * Whether a quote was read before the loan's last prepayment (the last on or before `until`): its figures are of the debt before it. One read
 * on the prepayment's own day counts as after it, as an agreed payment stated that day does (`loanAgreedPayment.ts`).
 */
export function isQuoteFromBeforePrepayment(quote: Pick<StoredLenderQuote, "loan_account_id" | "read_at">, until?: string): boolean {
  const prepaidOn = lastPrepaymentOn(quote.loan_account_id, until);
  return prepaidOn != null && chileWallClockAt(new Date(quote.read_at)).ymd < prepaidOn;
}

/**
 * The quote a cuota paid on `paidOn` was charged by, or null: one read before a prepayment that came first
 * states a minimum the lender did not charge.
 */
export function mortgageLenderQuoteOfPaidCuota(loanAccountId: number, cuota: number, paidOn: string): StoredLenderQuote | null {
  const quote = mortgageLenderQuoteForCuota(loanAccountId, cuota);
  return quote && !isQuoteFromBeforePrepayment(quote, paidOn) ? quote : null;
}

/**
 * The latest due day a stored quote of loan `loanAccountId` names, or null (the scheduler's question). One from
 * before the last prepayment is not counted: nothing shows it, so the portal is read again.
 */
export function latestMortgageLenderQuoteDueOn(loanAccountId: number): string | null {
  const quotes = db.prepare(`SELECT loan_account_id, due_on, read_at FROM mortgage_lender_quotes WHERE loan_account_id = ? ORDER BY due_on DESC`).all(loanAccountId) as Pick<
    StoredLenderQuote,
    "loan_account_id" | "due_on" | "read_at"
  >[];
  return quotes.find((q) => !isQuoteFromBeforePrepayment(q))?.due_on ?? null;
}

/**
 * The month (YYYY-MM) the ledger's last regular cuota on its schedule was due in: the lender calls a cuota
 * due on the last day it can be paid, so in the month its window ends. Null when the ledger has no regular
 * cuota, or nobody stated the cuota's day.
 */
export function lastLedgerCuotaDueMonth(ledger: readonly DeptoMortgageSheetRow[], terms: ScheduleTerms): string | null {
  const scheduled = lastLedgerCuotaScheduleMonth(ledger, terms);
  return scheduled == null || terms.cuota_day == null ? null : mortgageCuotaWindow(scheduled, terms.cuota_day).end.slice(0, 7);
}

/** The lender whose portal the `metlife_read` request reads. */
export const METLIFE_LENDER = "metlife";

/** The MetLife loans still owed whose quote day nobody stated: the portal is not read until they do (`mortgage-cuota-day-missing:<loan>`). */
export function metlifeLoansWithoutCuotaDay(): number[] {
  return sourceSwitchedOff(METLIFE_LENDER) ? [] : loansOfLender(METLIFE_LENDER).filter((id) => loanTerms(id).cuota_day == null && !isLoanPaidOff(deptoLedgerForLoan(id)));
}

/**
 * What `decideMetlifeRead` needs from the database (all but the clock and the last request); `quoteDays`
 * null is a portal not to read. With no loan on file yet the portal is still read once the person turned it
 * on: its readings wait for the loan, and say themselves what the ledger would (the latest cuota quoted, and
 * the latest paid). A loan on file whose cuota day nobody stated is not read: no day is assumed for it. Nor is one
 * paid off: the lender has no cuota left to quote, and the read would be asked for every hour.
 */
export function metlifeReadInputs(): {
  quoteDays: MetlifeQuoteDays | null;
  latestQuoteDueOn: string | null;
  ledgerLastDueMonth: string | null;
  receipts: { due_on: string; paid_on: string }[];
} {
  const loanId = loanAccountIdForLenderOptional(METLIFE_LENDER);
  const terms = loanTerms(loanId);
  if (loanId == null ? !sourceStatedOn(METLIFE_LENDER) : terms.cuota_day == null || isLoanPaidOff(deptoLedgerForLoan(loanId))) {
    return { quoteDays: null, latestQuoteDueOn: null, ledgerLastDueMonth: null, receipts: [] };
  }
  const receipts = db
    .prepare(`SELECT due_on, paid_on FROM mortgage_payment_receipts WHERE lender = ? ORDER BY due_on`)
    .all(METLIFE_LENDER) as { due_on: string; paid_on: string }[];
  // What the readings that wait state, for a loan not on file yet or one whose ledger cannot take them all.
  const waiting = waitingLenderReadings(METLIFE_LENDER).map((r) => r.payload);
  const quoted = waiting.flatMap((p) => p.pending.map((c) => c.due_on));
  const paid = waiting.flatMap((p) => p.history.filter((h) => h.status === "paid").map((h) => h.due_on));
  const stored = loanId == null ? null : { quote: latestMortgageLenderQuoteDueOn(loanId), paid: lastLedgerCuotaDueMonth(deptoLedgerForLoan(loanId), terms) };
  const latest = (days: (string | null | undefined)[]): string | null => days.filter((d) => d != null).sort().at(-1) ?? null;
  return {
    quoteDays: terms.cuota_day != null ? { cuota_day: terms.cuota_day } : { stated_until: latest([...quoted, ...paid]) },
    latestQuoteDueOn: latest([...quoted, stored?.quote]),
    ledgerLastDueMonth: latest([...paid.map((d) => d.slice(0, 7)), stored?.paid]),
    receipts,
  };
}

/**
 * The lender's quote of the cuota after the ledger's last regular one on loan `loanAccountId`, as
 * the scenario table and «Upcoming» read it; null when none is stored, or none since the loan's last
 * prepayment: the computed minimum is shown until the portal is read again.
 */
export function nextCuotaQuoteForLoan(loanAccountId: number, ledger: readonly DeptoMortgageSheetRow[]): MortgageCuotaQuote | null {
  const numeric = ledger.map((r) => numericCuota(r.cuota)).filter((n): n is number => n != null);
  if (numeric.length === 0) return null;
  const next = Math.max(...numeric) + 1;
  const q = mortgageLenderQuoteForCuota(loanAccountId, next);
  return q && !isQuoteFromBeforePrepayment(q) ? { cuota: q.cuota, min_uf: q.min_uf, max_uf: q.max_uf } : null;
}
