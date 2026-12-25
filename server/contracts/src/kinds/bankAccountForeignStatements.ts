import { z } from "zod";
import { hasAtMostCents, isCartolaText, isoDateSchema } from "../formats/index.js";
import { defineIngestKind } from "../defineKind.js";

/** As printed, to the cent: a document that does not print its currency still prints two decimals. */
const amount = z.number().refine(hasAtMostCents, { message: "amount must be in cents" });
const cartolaCell = z.string().refine(isCartolaText, { message: "not in the shared cartola reading (cartolaText): spaces, accent damage" });

export const foreignStatementMovementSchema = z
  .object({
    branch: cartolaCell,
    description: cartolaCell,
    document_no: cartolaCell,
    /** Signed: a credit positive, a debit negative. */
    amount: amount.refine((n) => n !== 0, { message: "a movement of zero" }),
    /** The payment order an incoming wire's row names, as the bank's notice of the wire does. */
    wire_reference: z.string().trim().min(1).max(64).nullable(),
  })
  .strict();

/** A day the statement prints a balance for, with its movements. */
export const foreignStatementDaySchema = z
  .object({
    /**
     * Every date of the period the printed DD/MM can be, oldest first: one, but for a statement
     * whose period holds that day in more than one year.
     */
    dates: z.array(isoDateSchema).min(1),
    closing_balance: amount,
    movements: z.array(foreignStatementMovementSchema),
  })
  .strict();

export const foreignBankStatementSchema = z
  .object({
    /** The document it came from (a file name): provenance, and the import log's label. */
    document: z.string().min(1).max(512),
    period_from: isoDateSchema,
    period_to: isoDateSchema,
    opening_balance: amount,
    closing_balance: amount,
    /** Oldest first, as printed. */
    days: z.array(foreignStatementDaySchema),
  })
  .strict();

export type ForeignBankStatement = z.infer<typeof foreignBankStatementSchema>;

/**
 * Statements of a bank account held in a foreign currency which they do not name (Santander's
 * «CUENTA CORRIENTE ME»): the server knows the currency from the account's number or from a wire a
 * statement lists. Each statement is applied or refused on its own.
 */
export const bankAccountForeignStatementsKind = defineIngestKind({
  kind: "bank_account.foreign_statements",
  schema_version: 1,
  description: "A foreign-currency bank account's statements: periods, daily balances and movements.",
  ref: "read",
  payload: z
    .object({
      account: z.object({ issuer: z.enum(["santander"]), number: z.string().regex(/^\d{5,20}$/) }).strict(),
      statements: z.array(foreignBankStatementSchema),
    })
    .strict(),
});

export type BankAccountForeignStatementsPayload = z.infer<typeof bankAccountForeignStatementsKind.payload>;

/** `details` of an applied `bank_account.foreign_statements`. */
export type BankAccountForeignStatementsApplyDetails = {
  /** Null when no account could be told: every statement is then waiting or refused. */
  account_id: number | null;
  files: {
    /** `pdf:<document>`, as the peso cartolas are logged. */
    file: string;
    /** The month the period ends in. */
    period_month: string;
    /**
     * imported | skipped_already_imported | refused | waiting (nothing of either written: `problems`
     * says why). `waiting`: another document has to say what this one does not print, which is no failure.
     */
    status: string;
    movements_parsed: number;
    movements_imported: number;
    /** Rows the ledger already held, which the statement confirms. */
    movements_confirmed: number;
    error: string | null;
    problems: string[];
  }[];
  report: string[];
};
