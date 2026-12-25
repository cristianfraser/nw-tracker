import { z } from "zod";
import { currencyCodeSchema } from "../formats/index.js";
import { defineIngestKind } from "../defineKind.js";
import type { TermDepositSettlement } from "./termDepositReceipt.js";

/**
 * A bank's yearly certificate of what its term deposits paid (Chile: DJ 1890), the second source of
 * the facts `term_deposit.receipt` states. The source ref names the certificate (bank, year, number).
 *
 * `periods`: each period paid for in `year`. A deposit that renews has one per renewal, under one
 * number; a period that ends in another year is in that year's certificate. The certificate does not
 * say whether a deposit renewed after its last period or was paid out.
 */
export const termDepositCertificateKind = defineIngestKind({
  kind: "term_deposit.certificate",
  schema_version: 1,
  description: "A bank's yearly certificate of the term-deposit periods it paid for.",
  ref: "document",
  payload: z
    .object({
      /** Bank slug («santander»). */
      bank: z.string().regex(/^[a-z][a-z0-9_]*$/),
      year: z.number().int().min(1990).max(2100),
      /** The certificate's own number, digits only. */
      certificate_number: z.string().regex(/^\d+$/),
      periods: z.array(
        z
          .object({
            /** The bank's deposit number, digits only: the same one its receipts state. */
            deposit_number: z.string().regex(/^\d+$/),
            currency: currencyCodeSchema,
            start_on: z.iso.date(),
            /** The day the bank paid or renewed it: a bank day, where a receipt may state a weekend. */
            end_on: z.iso.date(),
            principal: z.number().positive(),
            payout: z.number().positive(),
          })
          .strict()
          .refine((p) => p.end_on > p.start_on, { message: "end_on must be after start_on" })
          .refine((p) => p.payout >= p.principal, { message: "a deposit pays at least its principal" })
      ),
    })
    .strict()
    .refine((c) => c.periods.every((p) => p.end_on.startsWith(`${c.year}-`)), { message: "every period must end in the certificate's year" }),
});

export type TermDepositCertificatePayload = z.infer<typeof termDepositCertificateKind.payload>;

/** `details` of an applied certificate. */
export type TermDepositCertificateApplied = TermDepositSettlement & {
  /** Its deposits that a receipt states too, and the ones only a certificate knows. */
  confirmed: string[];
  only_in_certificate: string[];
  /** Deposits whose receipt states an end in the certificate's year, and that it does not list. */
  only_in_receipts: string[];
};
