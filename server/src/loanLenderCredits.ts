/**
 * Which loan a lender's document is of. An imported loan says it by its `lender_pattern` role; a loan
 * created by hand by the credit number the lender prints (`loan_lender_credits`, migration 512),
 * recorded once the lender's own figures closed on its ledger (`mortgageLenderReadings.ts`). A leaf.
 */
import { accountsWithRole, propertyLoanPairsWithLoan, storedRolesOfAccount } from "./accountRoles.js";
import { db } from "./db.js";

export type LenderCredit = { lender: string; credit_number: string };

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

/** Every loan of lender `lender`. */
export function loansOfLender(lender: string): number[] {
  const byCredit = db.prepare(`SELECT loan_account_id FROM loan_lender_credits WHERE lender = ? ORDER BY loan_account_id`).all(lender) as {
    loan_account_id: number;
  }[];
  return [...new Set([...loansNamingLender(lender), ...byCredit.map((r) => r.loan_account_id)])];
}

/** The one loan of lender `lender`, or null when none; several throw. */
export function loanAccountIdForLenderOptional(lender: string): number | null {
  return onlyLoan(lender, loansOfLender(lender));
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

/** Takes the credit from a loan, and keeps that a person said it is not its. */
export function refuseLoanLenderCredit(loanAccountId: number, { lender, credit_number }: LenderCredit): void {
  db.prepare(`DELETE FROM loan_lender_credits WHERE loan_account_id = ? AND lender = ? AND credit_number = ?`).run(loanAccountId, lender, credit_number);
  db.prepare(`INSERT INTO loan_lender_credit_refusals (loan_account_id, lender, credit_number) VALUES (?, ?, ?) ON CONFLICT DO NOTHING`).run(loanAccountId, lender, credit_number);
}

/** Takes a refusal back; false when there is none. */
export function dropLenderCreditRefusal(loanAccountId: number, { lender, credit_number }: LenderCredit): boolean {
  return db.prepare(`DELETE FROM loan_lender_credit_refusals WHERE loan_account_id = ? AND lender = ? AND credit_number = ?`).run(loanAccountId, lender, credit_number).changes > 0;
}

/** The credits a person said are not this loan's. */
export function refusedCreditsOfLoan(loanAccountId: number): LenderCredit[] {
  return db.prepare(`SELECT lender, credit_number FROM loan_lender_credit_refusals WHERE loan_account_id = ? ORDER BY lender, credit_number`).all(loanAccountId) as LenderCredit[];
}

export const isRefusedCredit = (loanAccountId: number, lender: string, creditNumber: string): boolean =>
  refusedCreditsOfLoan(loanAccountId).some((c) => c.lender === lender && c.credit_number === creditNumber);

/** The credit number a loan is known by, or null: an imported one is named by its lender alone. */
export function creditOfLoan(loanAccountId: number): LenderCredit | null {
  return (
    (db.prepare(`SELECT lender, credit_number FROM loan_lender_credits WHERE loan_account_id = ?`).get(loanAccountId) as
      | LenderCredit
      | undefined) ?? null
  );
}

/** Who says which lender a loan is of: the credit's slug, or `import` for the words an importer gave it. */
export function loanLenderNames(loanAccountId: number): string[] {
  const credit = creditOfLoan(loanAccountId);
  if (credit) return [credit.lender];
  return storedRolesOfAccount(loanAccountId).some((r) => r.role === "lender_pattern") ? ["import"] : [];
}
