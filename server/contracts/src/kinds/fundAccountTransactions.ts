import { z } from "zod";
import { yearMonthSchema } from "../formats/index.js";
import { defineIngestKind } from "../defineKind.js";

/**
 * A fund manager's certificate of transactions: every subscription and redemption of each
 * investment (goal), in pesos and in fund units, as the certificate lists them. The server
 * reconciles them against the fund accounts it keeps — a transaction no existing flow covers is
 * added (when applied), nothing already there is changed — and records each listed unit value.
 * Only rows that move money or units are sent; the certificate's daily balance rows are not.
 */

export const fundTransactionSchema = z
  .object({
    date: z.iso.date(),
    /** The investment (goal) as the certificate names it: the manager's id and the given name. */
    investment: z.object({ id: z.string().min(1).max(64), name: z.string().max(200) }).strict(),
    /** The payment channel as printed (`Transferencia electronica`, a bonus, a transfer between funds); null when blank. */
    medio: z.string().min(1).max(200).nullable(),
    clp_in: z.number(),
    clp_out: z.number(),
    units_in: z.number(),
    units_out: z.number(),
    /** The unit value the row prints, pesos per unit; null when absent. */
    unit_value: z.number().positive().nullable(),
  })
  .strict();

export type FundTransaction = z.infer<typeof fundTransactionSchema>;

/** What the certificate's daily rows state of one investment, with which its account can be declared and its ledger closed. */
export const fundInvestmentSchema = z
  .object({
    id: z.string().min(1).max(64),
    name: z.string().max(200),
    /** The APV régimen its printed name states («… APV-A»); null when it states none. */
    apv_regime: z.enum(["a", "b"]).nullable(),
    /** Every fund and serie its rows name. */
    holdings: z.array(z.object({ fund: z.string().max(200), serie: z.string().max(64) }).strict()).min(1),
    /** The last day the certificate covers, and the units it prints as held then. */
    last_day: z.iso.date(),
    units_balance: z.number(),
    /** The unit value it prints for each day, in order. */
    unit_values: z.array(z.tuple([z.iso.date(), z.number().positive()])),
  })
  .strict();

export type FundInvestment = z.infer<typeof fundInvestmentSchema>;

export const fundAccountTransactionsKind = defineIngestKind({
  kind: "fund_account.transactions",
  schema_version: 2,
  description: "A fund manager's certificate of transactions: subscriptions and redemptions per investment, in pesos and units.",
  ref: "read",
  payload: z
    .object({
      provider: z.enum(["fintual"]),
      /** The certificate file: provenance for the report. */
      document: z.string().min(1).max(256),
      /** Ignore transactions after this month (`YYYY-MM`); the server's current month when null. */
      max_month: yearMonthSchema.nullable(),
      transactions: z.array(fundTransactionSchema),
      /** Every investment the certificate lists. */
      investments: z.array(fundInvestmentSchema).optional(),
      /**
       * Sent by a run, not by a person: investments nobody declared are declared once proven, and rows are
       * written only on accounts built from documents, and only when the ledger then closes on the certificate.
       */
      automatic: z.literal(true).optional(),
    })
    .strict(),
});

export type FundAccountTransactionsPayload = z.infer<typeof fundAccountTransactionsKind.payload>;

/** `details` of an applied `fund_account.transactions`. */
export type FundAccountTransactionsApplyDetails = {
  accounts_ensured: number;
  /** Transactions an existing flow covers (a single-leg row, a transfer leg, an earlier import). */
  matched: number;
  /** Transactions no flow covers — added when applied. `account` is the fund account's import key. */
  missing: { account: string; date: string; amount_clp: number }[];
  /**
   * Transactions whose pesos and units stand on an account known only by a name (`on_account_id`): the
   * same goal under a name nobody has confirmed. Never added; a condition asks whose name it is.
   */
  held?: { account: string; date: string; amount_clp: number; on_account_id: number }[];
  /** Flows on the fund accounts no transaction covers (manual entries, older certificates) — never changed. */
  db_only: { account: string; date: string; amount_clp: number; kind: string }[];
  /** Unit values recorded from the certificate. */
  fund_unit_rows: number;
  /** Matched flows with no units on file, given the certificate's. */
  filled?: { account: string; date: string; amount_clp: number }[];
  /** Matched flows whose units on file are not the certificate's: never changed. */
  differs?: { account: string; date: string; amount_clp: number; units_on_file: number; units_stated: number }[];
  /** Investments with rows that no declared account is for, and why nothing of theirs was imported. */
  skipped?: { investment_id: string; name: string; transactions: number; why: string }[];
  /** What an automatic run did, one line each. */
  notes?: string[];
};
