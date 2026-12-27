import { z } from "zod";
import { currencyCodeSchema } from "../formats/index.js";
import { defineIngestKind } from "../defineKind.js";

/**
 * A bank's receipt for one term deposit (depósito a plazo): `opened` when it is placed, `collected`
 * when a renewable one is paid out. The source ref is the mail's message id.
 *
 * `opened`: the principal placed, and what the bank says it will pay on `end_on`. `collected`: the
 * last period's principal and first day, and what was paid on `end_on`; a deposit renewed several
 * times states only its last period.
 */
export const termDepositReceiptKind = defineIngestKind({
  kind: "term_deposit.receipt",
  schema_version: 1,
  description: "A bank's receipt for a term deposit placed or paid out.",
  ref: "document",
  payload: z
    .object({
      /** Bank slug («santander»). */
      bank: z.string().regex(/^[a-z][a-z0-9_]*$/),
      /** The bank's deposit number, digits only: with the bank and the event, the receipt's identity. */
      deposit_number: z.string().regex(/^\d+$/),
      event: z.enum(["opened", "collected"]),
      currency: currencyCodeSchema,
      principal: z.number().positive(),
      payout: z.number().positive(),
      start_on: z.iso.date(),
      end_on: z.iso.date(),
      /** Whether the deposit renews itself at `end_on` until it is collected. */
      renewable: z.boolean(),
    })
    .strict()
    .refine((p) => p.end_on > p.start_on, { message: "end_on must be after start_on" })
    .refine((p) => p.payout >= p.principal, { message: "a deposit pays at least its principal" }),
});

export type TermDepositReceiptPayload = z.infer<typeof termDepositReceiptKind.payload>;

/** What the ledger did with the stored receipts (`details` of an applied receipt, and the settle task's report). */
export type TermDepositSettlement = {
  account_id: number | null;
  /** Ledger rows written, restated or removed. */
  rows_changed: number;
  /** Deposits not booked: the account already had other rows from their first day or later. */
  covered: string[];
  /** Renewable deposits past their stated end with no payout seen: still counted, at the last amount the bank stated. */
  awaiting_payout: string[];
  /**
   * Deposits whose periods before the account's own first row for them were added from the documents.
   * `paid_on`: the checking debit that paid the first one, or null when none is on file.
   */
  added_before: { deposit_number: string; from: string; to: string; paid_on: string | null }[];
  /**
   * Renewals stated for other pesos (`principal`) than the deposit had reached (`payout`), with no checking line of the
   * difference on file: booked as stated, and both rows wait for the line.
   */
  open_differences: { deposit_number: string; on: string; payout: number; principal: number }[];
};
