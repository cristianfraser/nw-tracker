/** Request bodies of the pending-arrival write routes (`server/src/routes/pendingArrivals.ts`). */
import { z } from "zod";
import { trimmedText } from "./fields.js";

/**
 * `POST /api/pending-arrivals/:id/cancel`: money that will not arrive, closed by hand (a source
 * with no cancellation mail). `note` is the person's reason, kept as provenance only.
 */
export const cancelPendingArrivalSchema = z.object({
  note: trimmedText.max(300, "note must be at most 300 characters").nullish(),
});

export type CancelPendingArrivalInput = z.input<typeof cancelPendingArrivalSchema>;
