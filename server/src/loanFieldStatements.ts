/**
 * What a person and a lender each say of a loan (`loan_field_statements`, migration 545), for the
 * fields the ledger has no row for, and a lender's own word on the ones it has. The lender's is the
 * one read; where the person's differs, `mortgage-field-differs:<loan>:<field>` asks which is right
 * (`loanFieldConditions.ts`). A leaf.
 */
import { MORTGAGE_FIELDS, type MortgageFacts } from "nw-tracker-contracts";
import { db } from "./db.js";
import { fromMinorIn, toMinorIn } from "./displayUnits.js";

export const STATED_LOAN_FIELDS = [
  "loan.payment_type", "loan.cuota_day", "loan.grace_cuotas", "loan.first_cuota_number", "loan.charged_outside_balance", "loan.outside_balance_owed", "loan.agreed_payment",
  "loan.starts_on", "loan.original_principal", "loan.balance_after_grace", "loan.term_cuotas", "loan.annual_rate", "loan.life_insurance_factor", "loan.first_cuota_on",
] as const;
export type StatedLoanField = (typeof STATED_LOAN_FIELDS)[number];

const PERSON = "person";

export type FieldStatement = { field: StatedLoanField; source: string; value: string | number; currency: string | null; stated_on: string };

type Row = { field: StatedLoanField; source: string; amount_minor: number | null; currency: string | null; day: string | null; number: number | null; choice: string | null; stated_on: string };

export function fieldStatementsOfLoan(loanAccountId: number): FieldStatement[] {
  const rows = db
    .prepare(`SELECT field, source, amount_minor, currency, day, number, choice, stated_on FROM loan_field_statements WHERE loan_account_id = ? ORDER BY field, source`)
    .all(loanAccountId) as Row[];
  return rows.map((r) => {
    const value = r.amount_minor != null && r.currency != null ? fromMinorIn(r.amount_minor, r.currency) : (r.day ?? r.number ?? r.choice);
    if (value == null) throw new Error(`loan ${loanAccountId}: ${r.field} of ${r.source} has no value`);
    return { field: r.field, source: r.source, value, currency: r.currency, stated_on: r.stated_on };
  });
}

export const isPersonsStatement = (s: FieldStatement): boolean => s.source === PERSON;

/** The value a field is read by: the lender's when it states one, else the person's; null when neither does. */
export function loanFieldValue(loanAccountId: number, field: StatedLoanField): FieldStatement | null {
  const own = fieldStatementsOfLoan(loanAccountId).filter((s) => s.field === field);
  return own.find((s) => !isPersonsStatement(s)) ?? own[0] ?? null;
}

function writeStatement(loanAccountId: number, field: StatedLoanField, source: string, value: string | number, currency: string, statedOn: string): void {
  const type = MORTGAGE_FIELDS[field].type;
  const amount = type === "amount" ? toMinorIn(Number(value), currency) : null;
  const day = type === "day" ? value : null;
  const choice = type === "payment_type" || type === "outside_answer" ? value : null;
  // The write log leaves `stated_on` out, and an agreed payment holds by its day (`loanAgreedPayment.ts`): the
  // same figure stated again later is written as a new row, or the cached pages would go on asking for it.
  if (field === "loan.agreed_payment") {
    db.prepare(`DELETE FROM loan_field_statements WHERE loan_account_id = ? AND field = ? AND source = ? AND stated_on < ?`).run(loanAccountId, field, source, statedOn);
  }
  db.prepare(
    `INSERT INTO loan_field_statements (loan_account_id, field, source, amount_minor, currency, day, number, choice, stated_on) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (loan_account_id, field, source) DO UPDATE SET amount_minor = excluded.amount_minor, currency = excluded.currency,
       day = excluded.day, number = excluded.number, choice = excluded.choice, stated_on = excluded.stated_on
       WHERE excluded.source = '${PERSON}' OR excluded.stated_on >= stated_on`
  ).run(loanAccountId, field, source, amount, amount == null ? null : currency, day, amount == null && day == null && choice == null ? value : null, choice, statedOn);
}

/** Keeps what a lender's reading of `statedOn` says of the loan itself; an older reading never replaces a newer one's word. */
export function recordLenderFields(loanAccountId: number, lender: string, facts: MortgageFacts, statedOn: string): void {
  const loan = facts.loan ?? {};
  for (const field of STATED_LOAN_FIELDS) {
    const value = loan[field.slice("loan.".length) as "starts_on"];
    if (value === undefined) continue;
    if (loan.currency === undefined) throw new Error(`${lender} states ${field} and not the loan's currency`);
    writeStatement(loanAccountId, field, lender, value, loan.currency, statedOn);
  }
}

/** Drops what a lender said of a loan that is not its. */
export function dropLenderFields(loanAccountId: number, lender: string): void {
  db.prepare(`DELETE FROM loan_field_statements WHERE loan_account_id = ? AND source = ?`).run(loanAccountId, lender);
}

/** Keeps what a person typed, whatever day their word before it carries: typing is always the newer one. Null takes their word back. */
export function recordPersonField(loanAccountId: number, field: StatedLoanField, value: string | number | null, loanCurrency: string, today: string): void {
  if (value == null) db.prepare(`DELETE FROM loan_field_statements WHERE loan_account_id = ? AND field = ? AND source = ?`).run(loanAccountId, field, PERSON);
  else writeStatement(loanAccountId, field, PERSON, value, loanCurrency, today);
}
