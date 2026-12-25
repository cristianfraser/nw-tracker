/**
 * The mortgage lender's stored quotes (`mortgage_lender_quotes`, migration 308, written by
 * `mortgageLenderStatementApply.ts`) and the lookups the readers and the run scheduler share: the
 * latest quote of a cuota, what the scheduler asks before a MetLife read.
 */
import { addCalendarMonths } from "nw-tracker-contracts";
import { db } from "./db.js";
import type { DeptoMortgageSheetRow } from "./deptoDividendosLedger.js";
import { deptoLedgerForLoan } from "./deptoLedgerFromMovements.js";
import { loanAccountIdForLenderOptional } from "./loanLenderCredits.js";
import { numericCuota } from "./mortgagePaymentCompute.js";
import { firstMortgageScheduleYmd, mortgageScheduleYmdForCuota, type MortgageCuotaQuote } from "./mortgageScenarioPayments.js";
import { waitingLenderReadings } from "./mortgageWaitingReadings.js";
import { sourceStatedOn } from "./sourceSwitches.js";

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

/** The latest due day any stored quote of loan `loanAccountId` names, or null (the scheduler's question). */
export function latestMortgageLenderQuoteDueOn(loanAccountId: number): string | null {
  const r = db.prepare(`SELECT MAX(due_on) AS d FROM mortgage_lender_quotes WHERE loan_account_id = ?`).get(loanAccountId) as {
    d: string | null;
  };
  return r.d ?? null;
}

/**
 * The month (YYYY-MM) the ledger's last regular cuota on its schedule was due in: cuota N is
 * scheduled the 11th of month S (`mortgageScenarioPayments.ts`, counted from the first cuota) and
 * due by the 10th of S + 1 (`mortgageCuotaDay.ts`). Null when the ledger has no regular cuota.
 */
export function lastLedgerCuotaDueMonth(ledger: readonly DeptoMortgageSheetRow[]): string | null {
  const numeric = ledger.map((r) => numericCuota(r.cuota)).filter((n): n is number => n != null);
  const first = firstMortgageScheduleYmd(ledger);
  if (numeric.length === 0 || !first) return null;
  const schedule = mortgageScheduleYmdForCuota(first, Math.min(...numeric), Math.max(...numeric));
  if (!schedule) return null;
  return addCalendarMonths(schedule.slice(0, 7), 1);
}

/** The lender whose portal the `metlife_read` request reads. */
export const METLIFE_LENDER = "metlife";

/**
 * What `decideMetlifeRead` needs from the database (all but the clock and the last request). With no
 * loan on file yet the portal is still read once the person turned it on: its readings wait for the
 * loan, and say themselves what the ledger would (the latest cuota quoted, and the latest paid).
 */
export function metlifeReadInputs(): {
  wanted: boolean;
  latestQuoteDueOn: string | null;
  ledgerLastDueMonth: string | null;
  receipts: { due_on: string; paid_on: string }[];
} {
  const loanId = loanAccountIdForLenderOptional(METLIFE_LENDER);
  if (loanId == null && !sourceStatedOn(METLIFE_LENDER)) return { wanted: false, latestQuoteDueOn: null, ledgerLastDueMonth: null, receipts: [] };
  const receipts = db
    .prepare(`SELECT due_on, paid_on FROM mortgage_payment_receipts WHERE lender = ? ORDER BY due_on`)
    .all(METLIFE_LENDER) as { due_on: string; paid_on: string }[];
  // What the readings that wait state, for a loan not on file yet or one whose ledger cannot take them all.
  const waiting = waitingLenderReadings(METLIFE_LENDER).map((r) => r.payload);
  const quoted = waiting.flatMap((p) => p.pending.map((c) => c.due_on));
  const paid = waiting.flatMap((p) => p.history.filter((h) => h.status === "paid").map((h) => h.due_on.slice(0, 7)));
  const stored = loanId == null ? null : { quote: latestMortgageLenderQuoteDueOn(loanId), paid: lastLedgerCuotaDueMonth(deptoLedgerForLoan(loanId)) };
  const latest = (days: (string | null | undefined)[]): string | null => days.filter((d) => d != null).sort().at(-1) ?? null;
  return { wanted: true, latestQuoteDueOn: latest([...quoted, stored?.quote]), ledgerLastDueMonth: latest([...paid, stored?.paid]), receipts };
}

/**
 * The lender's quote of the cuota after the ledger's last regular one on loan `loanAccountId`, as
 * the scenario table and «Upcoming» read it; null when none is stored.
 */
export function nextCuotaQuoteForLoan(loanAccountId: number, ledger: readonly DeptoMortgageSheetRow[]): MortgageCuotaQuote | null {
  const numeric = ledger.map((r) => numericCuota(r.cuota)).filter((n): n is number => n != null);
  if (numeric.length === 0) return null;
  const next = Math.max(...numeric) + 1;
  const q = mortgageLenderQuoteForCuota(loanAccountId, next);
  return q ? { cuota: q.cuota, min_uf: q.min_uf, max_uf: q.max_uf } : null;
}
