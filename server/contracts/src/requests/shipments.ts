/** Request bodies of the shipment write routes (`server/src/routes/shipments.ts`, docs/deliveries-plan.md §2.2). */
import { z } from "zod";
import { CARRIER_SLUGS } from "../kinds/purchaseShipments.js";

const day = z.iso.date({ error: "date must be YYYY-MM-DD" });

/** `POST /api/shipments/:id/date`: the day the person expects it (a `hand` reading; a later reading from any source wins). */
export const setShipmentDateSchema = z.object({ date: day }).strict();
export type SetShipmentDateInput = z.input<typeof setShipmentDateSchema>;

/** `POST /api/shipments/:id/delivered`: it arrived (`delivered_on` the day; absent = today, Chile). */
export const markShipmentDeliveredSchema = z.object({ delivered_on: day.nullish() }).strict();
export type MarkShipmentDeliveredInput = z.input<typeof markShipmentDeliveredSchema>;

/** `POST /api/shipments/:id/cancel`: it will not come. */
export const cancelShipmentSchema = z.object({}).strict();
export type CancelShipmentInput = z.input<typeof cancelShipmentSchema>;

/**
 * `POST /api/shipments/:id/tracking`: the carrier and its number (the answer to «Which carrier is
 * this?»), and whether the app reads the carrier for it (`tracking_enabled: false` = stop tracking).
 */
export const setShipmentTrackingSchema = z
  .object({
    carrier: z.enum(CARRIER_SLUGS).nullable(),
    tracking_ref: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9-]{4,40}$/, "tracking_ref is 4–40 letters, digits or dashes")
      .nullable(),
    tracking_enabled: z.boolean(),
  })
  .strict()
  .refine((b) => b.carrier == null || b.tracking_ref != null, { message: "a carrier needs its tracking number", path: ["tracking_ref"] });
export type SetShipmentTrackingInput = z.input<typeof setShipmentTrackingSchema>;
