import { z } from "zod";
import { grossLessWithholdingIsNet, isoDateSchema } from "../formats/index.js";
import { defineIngestKind } from "../defineKind.js";

/**
 * A broker document that itemizes dividends with their withholding: a monthly statement or a
 * certificate of capital events. The ledger already holds each dividend at the NET amount the
 * account received (from the notification mails); the document adds the gross and the tax
 * withheld abroad, which the server stores beside the ledger row it pairs the dividend with. It
 * never creates or changes a movement.
 */

const cents = z.number().nonnegative();

export const statementDividendSchema = z
  .object({
    /** The date the document prints for the dividend (its payment date). */
    date: isoDateSchema,
    symbol: z.string().regex(/^[A-Z][A-Z0-9.]{0,9}$/),
    gross: cents,
    withholding: cents,
    net: cents,
    per_share: z.number().positive().nullable(),
    position_qty: z.number().positive().nullable(),
    record_date: isoDateSchema.nullable(),
    withholding_rate_pct: z.number().nonnegative().nullable(),
    /** Who withheld the tax, when the document names it (`US`: IRS nonresident-alien withholding). */
    withholding_jurisdiction: z.string().regex(/^[A-Z]{2}$/).nullable(),
    /** The payee's tax country as printed (`CHL`). */
    tax_country: z.string().regex(/^[A-Z]{2,3}$/).nullable(),
  })
  .strict()
  .refine(grossLessWithholdingIsNet, { message: "gross − withholding must be the net" });

export type StatementDividend = z.infer<typeof statementDividendSchema>;

export const brokerDividendStatementKind = defineIngestKind({
  kind: "broker.dividend_statement",
  schema_version: 2,
  description: "A broker document itemizing dividends (gross, withholding, net) and sweep interest.",
  ref: "read",
  payload: z
    .object({
      broker: z.enum(["fintual"]),
      document: z
        .object({
          /** `monthly_statement`: the custodian's monthly cartola; `certificate`: a certificate of capital events. */
          kind: z.enum(["monthly_statement", "certificate"]),
          /** The file name: provenance, kept on each breakdown it writes. */
          name: z.string().min(1).max(256),
          /** The statement period `YYYY-MM`, or the certificate's issue date. */
          label: z.string().min(1).max(32),
        })
        .strict(),
      dividends: z.array(statementDividendSchema),
      /** Interest on the cash sweep — reported, never booked. */
      interest: z.array(z.object({ date: isoDateSchema, amount: cents, description: z.string().min(1).max(200) }).strict()),
    })
    .strict(),
});

export type BrokerDividendStatementPayload = z.infer<typeof brokerDividendStatementKind.payload>;

/** `details` of an applied `broker.dividend_statement`. */
export type BrokerDividendStatementApplyDetails = {
  dividends: {
    dividend: StatementDividend;
    /** The ledger's `dividend_payout` row, when exactly one matches. */
    movement_id: number | null;
    /** The same breakdown already stands (from this document class or a better one). */
    already_recorded: boolean;
    /** Why the dividend could not be paired: the document and the ledger disagree. */
    conflict: string | null;
    /** No ledger row yet, and recent enough that its mail may still come (what it waits for): not booked, no conflict. */
    waiting: string | null;
    /** No ledger row, and too old to expect one: not booked, no conflict. */
    history_gap: boolean;
    /** What the write did (`inserted`, `updated`, `unchanged`, …); null in a dry run or on a conflict. */
    outcome: string | null;
  }[];
};
