/**
 * The «mortgage» benchmarks: one per loan with its yearly rate on file, its currency's index
 * compounded at that rate. Built at each read from the loan's own data, never a `benchmarks` row.
 */
import { accountProfile } from "./accountProfile.js";
import { propertyLoanPairsWithLoan } from "./accountRoles.js";
import { db } from "./db.js";
import { loanTerms } from "./loanTerms.js";

/** The only currency with an index series a level can be built on (`indexPlusRateLevels`). */
export const LOAN_BENCHMARK_INDEX = "uf";

export type LoanBenchmark = { slug: string; loanAccountId: number; ratePct: number; /** The loan's name, when several loans have one. */ name: string | null };

export function listLoanBenchmarks(): LoanBenchmark[] {
  const rows = propertyLoanPairsWithLoan().flatMap(({ loanAccountId }) => {
    const currency = db.prepare(`SELECT loan_currency FROM loan_payments WHERE loan_account_id = ? LIMIT 1`).pluck().get(loanAccountId);
    const rate = loanTerms(loanAccountId).annual_rate;
    if (currency !== LOAN_BENCHMARK_INDEX || rate == null) return [];
    // The percentage as typed: 0.07 × 100 is not 7.
    return [{ slug: `mortgage:${loanAccountId}`, loanAccountId, ratePct: Math.round(rate * 1e10) / 1e8 }];
  });
  return rows.map((r) => ({ ...r, name: rows.length > 1 ? accountProfile(r.loanAccountId).name : null }));
}
