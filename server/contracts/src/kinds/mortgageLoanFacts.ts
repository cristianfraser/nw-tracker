import { z } from "zod";
import { defineIngestKind } from "../defineKind.js";
import { MORTGAGE_FIELD_KEYS, mortgageFactsSchema, type MortgageField } from "../mortgageFields.js";

const field = z.enum(MORTGAGE_FIELD_KEYS as [MortgageField, ...MortgageField[]]);

/** What the ledger needs of a reading to take its cuotas; whatever else a source has fills in more. */
const NEEDED = [
  "loan.currency", "loan.payment_currency", "loan.current_balance", "loan.balance_on",
  "cuota.number", "cuota.paid_on", "cuota.total", "cuota.principal", "cuota.interest", "cuota.insurance_fire", "cuota.insurance_life",
] as const satisfies readonly MortgageField[];

/**
 * One reading of any lender's loan, in the terms of the mortgage field set (`mortgageFields.ts`):
 * the fields its source says it supplies, and those fields. A field it always supplies and leaves
 * out, or one it does not declare, is refused. The lender and its credit number are the envelope's.
 * Cuotas are the paid ones, a month of grace one of zero. A `read` kind, sent every time it is read.
 */
export const mortgageLoanFactsKind = defineIngestKind({
  kind: "mortgage.loan_facts",
  schema_version: 1,
  description: "One reading of a mortgage at any lender: the fields its source declares, and their values.",
  ref: "read",
  payload: z
    .object({
      /** Lender slug («metlife»). */
      lender: z.string().regex(/^[a-z][a-z0-9_]*$/),
      credit_number: z.string().trim().min(1),
      read_at: z.iso.datetime({ offset: true }),
      supplies: z.object({ always: z.array(field), when_stated: z.array(field) }).strict(),
      /** Any field of the set here; which ones it must and may have is `supplies`, checked below. */
      facts: mortgageFactsSchema({ always: [], when_stated: MORTGAGE_FIELD_KEYS }),
    })
    .strict()
    .superRefine((p, ctx) => {
      const declared = [...p.supplies.always, ...p.supplies.when_stated];
      const own = declared.find((f, i) => f === "loan.lender" || f === "loan.credit_number" || declared.indexOf(f) !== i);
      if (own) {
        ctx.addIssue({ code: "custom", path: ["supplies"], message: `${own} is declared twice, or is the envelope's` });
        return;
      }
      for (const f of NEEDED) if (!p.supplies.always.includes(f)) ctx.addIssue({ code: "custom", path: ["supplies"], message: `a source has to supply ${f}` });
      const checked = mortgageFactsSchema(p.supplies).safeParse(p.facts);
      if (!checked.success) for (const i of checked.error.issues) ctx.addIssue({ code: "custom", path: ["facts", ...i.path], message: i.message });
      for (const [i, c] of (p.facts.cuotas ?? []).entries()) {
        const parts = [c.principal, c.extra_principal, c.interest, c.insurance_fire, c.insurance_life, c.insurance_other, c.default_interest, c.collection_fee, c.unexplained];
        const sum = parts.reduce<number>((a, v) => a + (v ?? 0), 0);
        if (Math.abs(sum - (c.total ?? 0)) > 1) ctx.addIssue({ code: "custom", path: ["facts", "cuotas", i], message: `the parts add up to ${sum}, not ${c.total}` });
      }
    }),
});

export type MortgageLoanFactsPayload = z.infer<typeof mortgageLoanFactsKind.payload>;
