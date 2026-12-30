/** Request bodies of the movement write routes (`server/src/routes/movements.ts`). */
import { z } from "zod";
import { SAVINGS_ROW_KINDS } from "../dto/savingsRows.js";

/**
 * `POST /api/accounts/:id/movements`: a JSON object whose fields the account decides — a
 * transfer, a trade, a cash or a peso movement each read their own (`validateMovementCreate`,
 * driven by the account's `movement_create` capability, which the client renders as its form).
 */
export const movementCreateBodySchema = z.record(z.string(), z.unknown());
export type MovementCreateBody = z.input<typeof movementCreateBodySchema>;

/** `PUT /api/accounts/:id/savings-rows/:movementId`: what a savings account's own row is. */
export const savingsRowKindSchema = z.object({
  kind: z.enum(SAVINGS_ROW_KINDS, { error: `kind must be one of ${SAVINGS_ROW_KINDS.join(", ")}` }),
});
export type SavingsRowKindUpdate = z.input<typeof savingsRowKindSchema>;

/** `PUT /api/accounts/:id/state-bonus/:movementId`: whether a deposit of an APV régimen A is the State's bonus. */
export const stateBonusAnswerSchema = z.object({ is_bonus: z.boolean({ error: "is_bonus must be true or false" }) });
export type StateBonusAnswer = z.input<typeof stateBonusAnswerSchema>;

/** `POST /api/accounts/:id/valuations`: a peso mark on a day (dates compare lexically downstream). */
export const valuationUpsertSchema = z.object({
  as_of_date: z
    .string({ error: "as_of_date must be YYYY-MM-DD" })
    .regex(/^\d{4}-\d{2}-\d{2}$/, "as_of_date must be YYYY-MM-DD"),
  value_clp: z.number({ error: "value_clp must be a finite number" }),
});
export type ValuationUpsert = z.input<typeof valuationUpsertSchema>;
