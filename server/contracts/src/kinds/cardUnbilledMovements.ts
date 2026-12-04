import { z } from "zod";
import { amountFitsCurrency, isoDateSchema, currencyCodeSchema } from "../formats/index.js";
import { defineIngestKind } from "../defineKind.js";
import { listingOrderSchema } from "../listingOrder.js";

const currency = currencyCodeSchema;

/** A card account as the issuer numbers it; the server maps it to its own card account. */
export const issuerCardAccountSchema = z
  .object({
    /** Issuer slug, e.g. `santander`. */
    issuer: z.string().regex(/^[a-z][a-z0-9_]*$/),
    /** The issuer's account (contract) number, digits only. */
    number: z.string().regex(/^\d+$/),
  })
  .strict();

/**
 * A purchase made in cuotas that the listing shows at its full principal. When cuota 1 bills
 * decides which facturación carries it; the count is often not listed yet (the statement will
 * print it), and is then null.
 */
export const cuotaPurchaseSchema = z
  .object({
    /** `purchase_cycle`: cuota 1 bills at the close of the cycle the purchase falls in; `next_cycle`: one close later. */
    first_cuota_bills: z.enum(["purchase_cycle", "next_cycle"]),
    cuota_count: z.number().int().positive().nullable(),
    /** Where the count came from: printed in the listing, or derived from the purchase's stamp tax. */
    count_source: z.enum(["printed", "stamp_tax"]).nullable(),
    /** The purchase's stamp tax in pesos, when the listing shows one (even if it gave no count). */
    stamp_tax_clp: z.number().int().positive().nullable(),
  })
  .strict()
  .refine((c) => (c.cuota_count == null) === (c.count_source == null), {
    message: "count_source is set exactly when cuota_count is",
  });

export const cardListingLineSchema = z
  .object({
    date: isoDateSchema,
    merchant: z.string().trim().min(1),
    currency,
    /** Debt-positive: a charge is positive, a payment or credit negative. Never zero. */
    amount: z.number(),
    /** The row exactly as the source rendered it (provenance; never matched on). */
    raw_text: z.string().min(1),
    cuota_purchase: cuotaPurchaseSchema.optional(),
    /**
     * Whose plastic made the movement, when the listing says: the account holder's card or an
     * additional cardholder's. Absent when the listing does not state it (a pending authorization).
     */
    holder: z.enum(["titular", "additional"]).optional(),
    /**
     * The bank paid a plan's whole outstanding principal off at once (the feed's «PREPAGO EN
     * CUOTAS»): a peso debit, no purchase and no new debt. The server pairs it with one plan.
     */
    plan_prepayment: z.literal(true).optional(),
    /** The issuer types this credit a nota de crédito: a refund of a purchase (a credit, never a payment). */
    credit_note: z.literal(true).optional(),
  })
  .strict()
  .superRefine((line, ctx) => {
    if (line.amount === 0 || !amountFitsCurrency(line.amount, line.currency)) {
      ctx.addIssue({
        code: "custom",
        path: ["amount"],
        message: `amount ${line.amount} is not a non-zero ${line.currency} amount`,
      });
    }
    if (line.plan_prepayment && (line.currency !== "clp" || line.amount <= 0)) { // convention-ok: Chilean cuota products bill in pesos only
      ctx.addIssue({ code: "custom", path: ["plan_prepayment"], message: "a plan prepayment is a peso debit" });
    }
    if (line.credit_note && line.amount >= 0) {
      ctx.addIssue({ code: "custom", path: ["credit_note"], message: "a credit note is a credit" });
    }
    if (line.cuota_purchase && line.currency !== "clp") { // convention-ok: Chilean cuota products bill in pesos only
      ctx.addIssue({ code: "custom", path: ["cuota_purchase"], message: "cuota purchases are in pesos" });
    }
  });

export type CardListingLine = z.infer<typeof cardListingLineSchema>;

/**
 * The latest close the issuer states in the listing: its date and the total it billed per
 * currency (debt-positive). A currency with a stated total is listed completely since that
 * close; null means the listing did not state it, and nothing about that currency's lines may be
 * inferred from their absence.
 */
export const observedCloseSchema = z
  .object({
    date: isoDateSchema,
    billed: z
      .object({ clp: z.number().int().nullable(), usd: z.number().nullable() })
      .strict()
      .refine((b) => b.clp != null || b.usd != null, { message: "a close states at least one currency" })
      .refine((b) => b.usd == null || amountFitsCurrency(b.usd, "usd"), { message: "usd has at most cents" }),
  })
  .strict();

export const cardListingSchema = z
  .object({
    account: issuerCardAccountSchema,
    close: observedCloseSchema.nullable(),
    lines: z.array(cardListingLineSchema),
    /** The order `lines` are listed in, when not the default (`listingOrder.ts`). */
    listing_order: listingOrderSchema.optional(),
  })
  .strict();

/** The issuer's own statement of a card's credit line, per currency. */
export const issuerCardBalanceSchema = z
  .object({
    account: issuerCardAccountSchema,
    card_last4: z.string().regex(/^\d{4}$/),
    currency,
    limit: z.number().nonnegative(),
    used: z.number().nonnegative(),
    available: z.number().nonnegative(),
  })
  .strict()
  .refine((b) => Math.round(b.limit * 100) === Math.round(b.used * 100) + Math.round(b.available * 100), {
    message: "limit must equal used + available to the cent",
  });

export const issuerCardBalancesSchema = z.discriminatedUnion("status", [
  z
    .object({
      status: z.literal("observed"),
      observed_at: z.iso.datetime({ offset: true }),
      rows: z.array(issuerCardBalanceSchema),
    })
    .strict(),
  z.object({ status: z.literal("unavailable"), reason: z.string().min(1) }).strict(),
]);

/**
 * What an issuer lists as not yet billed, per card, as of one observation: every movement since
 * the latest close (which the listing may state), plus optionally the issuer's own credit-line
 * balances. Each observation is a whole listing — a movement on file under the open cycle that a
 * complete listing no longer shows is one the issuer dropped.
 */
export const cardUnbilledMovementsKind = defineIngestKind({
  kind: "card.unbilled_movements",
  schema_version: 1,
  description: "A card issuer's unbilled movements since its latest close, with that close and its credit-line balances.",
  ref: "document",
  payload: z
    .object({
      observed_at: z.iso.datetime({ offset: true }),
      cards: z.array(cardListingSchema),
      /** Absent when the feeder does not read balances. */
      issuer_balances: issuerCardBalancesSchema.optional(),
    })
    .strict()
    .superRefine((p, ctx) => {
      const seen = new Set<string>();
      for (const [i, card] of p.cards.entries()) {
        const key = `${card.account.issuer}|${card.account.number}`;
        if (seen.has(key)) {
          ctx.addIssue({ code: "custom", path: ["cards", i, "account"], message: `card ${key} listed twice` });
        }
        seen.add(key);
      }
    }),
});

export type CardUnbilledMovementsPayload = z.infer<typeof cardUnbilledMovementsKind.payload>;

/** `details` of an applied `card.unbilled_movements` result (informational; not validated). */
export type CardUnbilledMovementsApplyDetails = {
  cards: {
    account: string;
    account_id: number;
    lines: number;
    inserted: number;
    skipped_duplicate: number;
    skipped_cuota_billing: number;
    batch_id: number | null;
    close: {
      date: string;
      billing_month: string;
      status: "new" | "seen";
      billed_clp: number | null;
      billed_usd: number | null;
      rows_billing_month: string;
      lines_moved_forward: number;
      provisional_check: { bank_total_clp: number; app_estimate_clp: number } | null;
    } | null;
    plans_created: {
      purchase_id: number;
      purchase_date: string;
      merchant: string;
      principal_clp: number;
      cuotas: number;
      kind: string;
      first_due_month: string;
    }[];
    first_due_nudges: { purchase_id: number; merchant: string | null; from: string | null; to: string; rule: string }[];
    cuota_lines_tagged: number;
    /**
     * Payment lines the app had planted (receipt, entered by hand) that the bank's own listing of
     * the same money restated in its wording (`replaced`: the planted line kept, its id the bank's
     * line's) or confirmed under the same key; ambiguous pairings left alone.
     */
    planted_payments: {
      replaced: { planted_line_id: number; bank_line_merchant: string; bank_line_date: string; amount: number; currency: string }[];
      confirmed_in_place: { planted_line_id: number; bank_line_merchant: string; amount: number; currency: string }[];
      ambiguous: { bank_line_merchant: string; bank_line_date: string; amount: number; currency: string; planted_line_ids: number[] }[];
    };
    /** Open-cycle lines the listing no longer shows, removed; null when no currency was mirrored. */
    removed_by_mirror:
      | { id: number; date: string; merchant: string | null; amount_clp: number | null; amount_usd: number | null }[]
      | null;
    /**
     * What the listing line planner did (a planned listing; absent from a server that does not plan):
     * rows on file again, lines restated in place under the bank's current wording, day, amount or
     * type, rows inserted, rows skipped and why, what it could not pair one to one.
     */
    listing_plan?: {
      exact_key: number;
      inserted: number;
      restated: { line_id: number; rule: string; merchant: string; date: string; amount: number; currency: string }[];
      skipped: { row_key: string; reason: string; line_id: number | null; plan_id: number | null }[];
      ambiguous: { pass: string; row_keys: string[]; line_ids: number[] }[];
      unpaired_line_ids: number[];
      /** Second copies of a row's line folded into it (an automatic charge's pending listing). Absent from an older server. */
      folds?: { from_line_id: number; into_line_id: number; entry: string }[];
      /** In a currency the listing does not prove complete: rows written beside unpaired lines of their amount under another name. */
      unproved_same_amount?: { line_ids: number[] }[];
    } | null;
    /**
     * A listing that states no close (the Lider BCI site), per currency the bank reported a cupo in:
     * the cupo identity that proves it complete (facturado + cuotas por facturar + listed rows = the
     * bank's cupo utilizado), and the same identity against the app after the write (`fault`: a proved
     * listing left the app's owed off the bank's). Absent from an older server.
     */
    cupo_identity?: {
      currency: string;
      bank_used: number;
      facturado: number;
      cuotas_por_facturar: number;
      listed: number;
      holds: boolean;
      app_owed_after: number | null;
      diff_after: number | null;
      fault: boolean;
    }[];
    /**
     * Currencies whose dropped purchases were kept (not annulled) because the same session's bank
     * cupo still counts them: the listing was short. Absent from an older server.
     */
    listing_short?: {
      currency: string;
      unpaired_lines: number;
      unpaired_amount: number;
      bank_used: number;
      app_owed: number;
      residual_ref: number;
    }[];
    /**
     * Merges a card-line write of this listing refused (they would put two cuota plans on one flow):
     * the lines stay as they were. Absent from an older server.
     */
    refused_plan_merges?: {
      kind: "fold" | "fold_onto_plan";
      from_line_id: number;
      to_line_id: number | null;
      to_plan_id: number | null;
      plan_ids: number[];
    }[];
  }[];
  issuer_balances:
    | { status: "absent" }
    | { status: "missing"; error: string }
    | { status: "recorded" | "seen"; capture_id: number; observed_at: string; snapshots: number };
};
