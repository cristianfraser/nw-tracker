import { z } from "zod";
import { defineIngestKind } from "../defineKind.js";
import { TRACKING_READERS } from "./purchaseShipments.js";

const day = z.iso.date();

/**
 * Where the goods stand, finer than `status`, in the app's terms (each reader maps its carrier's
 * codes into it; `status_code` stays the carrier's own, as provenance): `label_created` the carrier
 * knows the parcel, nothing moved; `in_transit` moving; `out_for_delivery` on the van today;
 * `available_for_pickup` waiting at a pickup point; `delivery_failed` an attempt missed (the carrier
 * tries again); `held` stopped (customs asking, an exception); `delivered`. Null when the carrier's
 * code names none of them (not found yet, no news for a long time, a code not mapped).
 */
export const SHIPMENT_STAGES = [
  "label_created",
  "in_transit",
  "out_for_delivery",
  "available_for_pickup",
  "delivery_failed",
  "held",
  "delivered",
] as const;
export type ShipmentStage = (typeof SHIPMENT_STAGES)[number];

/**
 * One pass of the carrier readers over the shipments the server listed (`shipments_to_track`,
  * docs/deliveries-plan.md §2.3): what each carrier says now. Only status, stage, estimated arrival
 * and the latest event's time and city leave a reader — names, street addresses, event texts and
 * partner ids are dropped in the reader. v2 added `stage` and `last_event`.
 * A read the server already holds adds nothing; a reader that failed is reported per shipment.
 */
export const shipmentTrackingKind = defineIngestKind({
  kind: "shipment.tracking",
  schema_version: 2,
  description: "Carrier tracking reads of the shipments the server asked for.",
  ref: "read",
  payload: z
    .object({
      reads: z.array(
        z
          .object({
            shipment_id: z.number().int().positive(),
            carrier: z.enum(TRACKING_READERS),
            tracking_ref: z.string().regex(/^[A-Za-z0-9-]{4,40}$/),
            /** When the reader asked, ISO UTC. */
            read_at: z.iso.datetime(),
            /**
             * The carrier's status in the app's terms; `unknown` = a code the reader has no mapping
             * for yet: the read still carries its estimated arrival, and the shipment's state is left
             * as it was.
             */
            status: z.enum(["expected", "in_transit", "delivered", "exception", "unknown"]),
            /** The carrier's own status code, as read. */
            status_code: z.string().trim().min(1).max(60),
            /** Where the goods stand in the app's terms (`SHIPMENT_STAGES`); null when the code names none. */
            stage: z.enum(SHIPMENT_STAGES).nullable(),
            /**
             * The carrier's latest event: when (ISO with its offset, or UTC) and the city it names (null
             * when it names none). Null when the carrier lists no event yet.
             */
            last_event: z
              .object({ at: z.iso.datetime({ offset: true }), place: z.string().trim().min(1).max(80).nullable() })
              .strict()
              .nullable(),
            /** The estimated arrival as a Chile day (or days); null when the carrier states none. */
            eta: z.object({ from: day, to: day }).strict().nullable(),
            /** The day it was delivered (Chile), when `status` is delivered. */
            delivered_on: day.nullable(),
          })
          .strict()
          .refine((r) => (r.status === "delivered") === (r.delivered_on != null), {
            message: "a delivered read states its day, and only a delivered read",
          })
      ),
      failures: z.array(
        z
          .object({
            shipment_id: z.number().int().positive(),
            carrier: z.enum(TRACKING_READERS),
            error: z.string().trim().min(1).max(500),
            /**
             * The reader could not tell which carrier the number is (17TRACK's auto-detection
             * found none): the server asks the person, and reads it again a day later.
             */
            carrier_unknown: z.boolean().optional(),
          })
          .strict()
      ),
    })
    .strict(),
});

export type ShipmentTrackingPayload = z.infer<typeof shipmentTrackingKind.payload>;
export type ShipmentTrackingRead = ShipmentTrackingPayload["reads"][number];

/** `details` of an applied `shipment.tracking`. */
export type ShipmentTrackingApplyDetails = {
  /** Per shipment read: whether it added a date reading and the state it is in now. */
  applied: { shipment_id: number; reading: boolean; state: string }[];
  failures: number;
};
