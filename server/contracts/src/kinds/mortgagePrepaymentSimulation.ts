import { z } from "zod";
import { defineIngestKind } from "../defineKind.js";

const text = z.string().trim().min(1);
const code = z.string().regex(/^[a-z]{2,5}$/);
const amount = z.number().nonnegative();

/**
 * What a mortgage lender says a prepayment would cost if it were paid by a day — MetLife
 * Hipotecario's «Liquidación prepago de crédito hipotecario» PDF. A simulation: the person may pay
 * on another day, another amount or never, and one prepayment can have several. The source ref is
 * the mail's message id, numbered from its second document on.
 */
export const mortgagePrepaymentSimulationKind = defineIngestKind({
  kind: "mortgage.prepayment_simulation",
  schema_version: 1,
  description: "A mortgage lender's simulation of a prepayment on a stated day.",
  ref: "document",
  payload: z
    .object({
      /** Lender slug («metlife»). */
      lender: z.string().regex(/^[a-z][a-z0-9_]*$/),
      credit_number: text,
      /** The day the figures are true for («Valores calculados al»). */
      quoted_on: z.iso.date(),
      /** `total`: a payoff of the whole loan. */
      kind: z.enum(["partial", "total"]),
      loan_currency: code,
      payment_currency: code,
      /** The amount the loan was granted for, in its currency. */
      original_loan: z.number().positive(),
      /** The capital prepaid, in the loan's currency. */
      capital_loan: z.number().positive(),
      /** The same capital and the other rows, in the payment currency. */
      capital: z.number().positive(),
      commission: amount,
      interest: amount,
      /** Rows of the prepayment the ledger has no column for (insurance, provisions, lifting costs). */
      other: amount,
      /** What was owed that day besides the prepayment: unpaid cuotas, their penalty and collection. */
      unpaid: amount,
      total: z.number().positive(),
    })
    .strict(),
});

/** Its rows and its total are each rounded to a coin on their own, so they can differ by this many coins. */
export const PREPAYMENT_SIMULATION_ROUNDING_COINS = 3;

export type MortgagePrepaymentSimulationPayload = z.infer<typeof mortgagePrepaymentSimulationKind.payload>;

/** `details` of an applied `mortgage.prepayment_simulation`. */
export type MortgagePrepaymentSimulationApplyDetails = {
  simulation_id: number;
  /** `on_file`: the same simulation came in another mail before. */
  outcome: "stored" | "on_file";
  /** The loan it is of, or null while none on file fits: it is matched again when one is added. */
  loan_account_id: number | null;
};
