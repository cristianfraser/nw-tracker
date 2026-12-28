/** Request bodies of the card write routes (`server/src/routes/creditCard.ts`). */
import { z } from "zod";

/** `PATCH /api/accounts/:id/cc-purchases/:purchaseId`: a manual plan's fields (null = unchanged). */
export const ccPurchasePatchSchema = z.object({
  purchase_date: z.string().nullish(),
  /**
   * The plan's total in its own currency (the plan's, which no patch changes: a hand-made plan's is
   * the card's billing frame, a line converted to cuotas the line's), at most to that currency's
   * coin (the route refuses finer decimals).
   */
  total_amount: z.number().nullish(),
  cuotas_totales: z.number().nullish(),
  merchant: z.string().nullish(),
  description: z.string().nullish(),
});
export type CcPurchasePatch = z.input<typeof ccPurchasePatchSchema>;

/** `POST /api/accounts/:id/annulled-purchases`: the purchase line the bank voided, and the day (checked by the server). */
export const annulledPurchaseCreateSchema = z.object({
  line_id: z.number({ error: "invalid statement line id" }).int("invalid statement line id").positive("invalid statement line id"),
  annulled_on: z.string(),
});
export type AnnulledPurchaseCreate = z.input<typeof annulledPurchaseCreateSchema>;

const CUOTAS_POSITIVE = "cuotas_totales must be a positive number or null";
/**
 * `PUT …/cc-statement-lines/:lineId/cuotas`: the card line's cuota count — a count converts the line
 * or changes its plan's count, null turns it back into one charge.
 */
export const lineCuotasSchema = z.object({
  cuotas_totales: z.number({ error: CUOTAS_POSITIVE }).positive(CUOTAS_POSITIVE).nullable(),
});
export type LineCuotas = z.input<typeof lineCuotasSchema>;

/** `POST …/imports/cc-web-paste`, `…/imports/cuenta-vista-web-paste`: the text as pasted. */
export const webPasteSchema = z.object({
  text: z.string({ error: "text is required" }).refine((t) => t.trim() !== "", { message: "text is required" }),
});
export type WebPaste = z.input<typeof webPasteSchema>;

const cardLast4 = z.string().regex(/^\d{4}$/, "a card is named by its last four digits");
/** `POST /api/credit-cards/join`, `…/two-cards`: the two cards of an open «two accounts for one card» condition are one, or are two. */
export const cardAccountsJoinSchema = z.object({ older_last4: cardLast4, newer_last4: cardLast4 }).strict();
export type CardAccountsJoin = z.input<typeof cardAccountsJoinSchema>;

/** `PUT /api/accounts/:id/card-closed`: the day the card was closed, or null to take that back. Which cards and days, the server says. */
export const cardClosedPutSchema = z.object({ closed_on: z.iso.date({ error: "closed_on must be a day (YYYY-MM-DD)" }).nullable() }).strict();
export type CardClosedPut = z.input<typeof cardClosedPutSchema>;

/**
 * `PUT /api/accounts/:id/cc-statements/:statementId/acceptance`: the owner takes an unverified statement
 * as it stands. `basis` is the one the statement was shown with (`CardUnverifiedStatementDto`).
 */
export const statementAcceptanceSchema = z.object({ basis: z.string({ error: "basis is required" }).min(1, "basis is required") }).strict();
export type StatementAcceptance = z.input<typeof statementAcceptanceSchema>;
