import { z } from "zod";
import { defineIngestKind } from "../defineKind.js";
import { pensionAccountFields, type PensionValueCheck } from "./pensionAccountCertificates.js";

/**
 * A pension account's balance in each fund, as the fund manager's home page states it — read every
 * night. The server compares the stated cuotas with each account's ledger: equal, it checks the stated
 * pesos against the app's value; different, it asks for the certificates
 * (`pension_account.certificates`), which say what moved.
 */
export const pensionAccountBalanceKind = defineIngestKind({
  kind: "pension_account.balance",
  schema_version: 2,
  description: "A pension account's stated balances and recent movements, from its home page.",
  ref: "document",
  payload: z.object(pensionAccountFields).strict(),
});

export type PensionAccountBalancePayload = z.infer<typeof pensionAccountBalanceKind.payload>;

/** One fund the site states or the ledger holds. */
export type PensionFundBalance = {
  fund: string;
  /** Null while no certificate has created the account. */
  account_id: number | null;
  /** 0 for a fund the ledger holds and the site no longer states. */
  stated_cuotas: number;
  ledger_cuotas: number;
  /** The stated cuotas differ from the ledger's: something moved — read the certificates. */
  certificates_needed: boolean;
  /** How far back its certificates go: all there is for a ledger with no row, else the last twelve months. */
  history: "full" | "recent";
  /** Null when the cuotas differ (the certificates come first). */
  value_check: PensionValueCheck | null;
};

/** `details` of an applied `pension_account.balance`. */
export type PensionAccountBalanceApplyDetails = {
  funds: PensionFundBalance[];
  certificates_needed: boolean;
  /** Data errors that fail the step. */
  problems: string[];
};
