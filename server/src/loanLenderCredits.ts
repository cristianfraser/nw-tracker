/**
 * Which loan a lender's document is of. An imported loan says it by its `lender_pattern` role; a loan
 * created by hand by the credit number the lender prints (`loan_lender_credits`, migration 512),
 * recorded once the lender's own figures closed on its ledger (`mortgageLenderReadings.ts`). A leaf.
 */
import { accountsWithRole, propertyLoanPairsWithLoan, storedRolesOfAccount } from "./accountRoles.js";
import { db } from "./db.js";

/** The loans whose `lender_pattern` words name lender `lender` (its slug, e.g. «metlife»). */
function loansNamingLender(lender: string): number[] {
  const want = lender.trim().toUpperCase();
  const loans = new Set(propertyLoanPairsWithLoan().map((p) => p.loanAccountId));
  return accountsWithRole("lender_pattern").filter(
    (id) =>
      loans.has(id) &&
      storedRolesOfAccount(id).some((r) => r.role === "lender_pattern" && r.param.split(/\s+/).includes(want))
  );
}

function onlyLoan(lender: string, ids: readonly number[]): number | null {
  if (ids.length > 1) {
    throw new Error(`mortgage lender «${lender}»: ${ids.length} loans name it (${ids.join(", ")}) — expected one`);
  }
  return ids[0] ?? null;
}

/** The one loan of lender `lender`, or null when none; several throw. */
export function loanAccountIdForLenderOptional(lender: string): number | null {
  const byCredit = db.prepare(`SELECT loan_account_id FROM loan_lender_credits WHERE lender = ? ORDER BY loan_account_id`).all(lender) as {
    loan_account_id: number;
  }[];
  return onlyLoan(lender, [...new Set([...loansNamingLender(lender), ...byCredit.map((r) => r.loan_account_id)])]);
}

/** The loan of one credit of a lender, or null while none on file is known to be it. */
export function loanOfLenderCredit(lender: string, creditNumber: string): number | null {
  const row = db
    .prepare(`SELECT loan_account_id FROM loan_lender_credits WHERE lender = ? AND credit_number = ?`)
    .get(lender, creditNumber) as { loan_account_id: number } | undefined;
  return row?.loan_account_id ?? onlyLoan(lender, loansNamingLender(lender));
}

/** Whether a stored credit number says which lender's loan `loanAccountId` is. */
export function loanHasLenderCredit(loanAccountId: number): boolean {
  return db.prepare(`SELECT 1 FROM loan_lender_credits WHERE loan_account_id = ?`).get(loanAccountId) !== undefined;
}

export function recordLoanLenderCredit(loanAccountId: number, lender: string, creditNumber: string): void {
  db.prepare(`INSERT INTO loan_lender_credits (loan_account_id, lender, credit_number) VALUES (?, ?, ?)`).run(loanAccountId, lender, creditNumber);
}
