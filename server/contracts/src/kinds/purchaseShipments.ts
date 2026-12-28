import { z } from "zod";
import { defineIngestKind } from "../defineKind.js";

const text = z.string().trim().min(1);
const day = z.iso.date();

/**
 * The stores whose mails the app reads for deliveries (docs/deliveries-plan.md §1.2). A slug, never
 * a printed name; the server names it for the calendar.
 */
export const PURCHASE_STORES = ["micoca_cola", "apple_store", "eden", "mercadolibre", "amazon"] as const;
export type PurchaseStore = (typeof PURCHASE_STORES)[number];

/**
 * The carriers the app has a tracking reader for (`ingest/src/carriers/`). A tracking number with
 * no carrier here is stored with carrier null and the server asks a person which carrier it is.
 */
export const CARRIER_SLUGS = ["dhl_supply_chain_cl"] as const;
export type CarrierSlug = (typeof CARRIER_SLUGS)[number];
/**
 * What reads a shipment's tracking number: its carrier's own reader, or `track17` — the 17TRACK
 * service, which reads a number with no carrier of its own (it detects the carrier itself). The
 * server lists `track17` only while `SHIPMENT_TRACKING_17TRACK_ENABLED` is on; it is never a
 * shipment's carrier.
 */
export const TRACKING_READERS = [...CARRIER_SLUGS, "track17"] as const;
export type TrackingReader = (typeof TRACKING_READERS)[number];

/** A delivery date as read (`readDeliveryDate`, `formats/deliveryDates.ts`): a day, a range, or a weekday's day. */
export const deliveryDateSchema = z
  .object({ from: day, to: day, precision: z.enum(["day", "range", "weekday"]) })
  .strict()
  .refine((d) => d.from <= d.to, { message: "a delivery date range ends on or after it starts" })
  .refine((d) => d.precision === "range" || d.from === d.to, { message: "only a range has two days" });

export type DeliveryDate = z.infer<typeof deliveryDateSchema>;

/**
 * One mail about goods bought online on their way (docs/deliveries-plan.md §2.2): a store's order
 * mail (the confirmation with its delivery days, a shipping mail with the carrier and its number)
 * or a courier's mail about the store's order (DispatchTrack «despachado … hoy», «Ya entregamos»).
 * The source ref is the mail's message id; one request per mail.
 *
 * `order_key` joins mails of one order across senders: the order number as the store prints it
 * with every character but letters and digits removed (DispatchTrack prints miCoca-Cola's
 * «<n>-01» as «<n>01»). A store mail creates the order; a courier mail only speaks of an order
 * already on file (the server answers `retry` until the store's mail is in). A store mail always
 * states its order number, and the day the order was placed only when it prints it: a day stated
 * is held to the one on file, an unstated one changes nothing.
 *
 * Each shipment is named by `shipment_ref` («Envío N») or, when the mail does not number its
 * shipments, by its `tracking_ref` (the order's shipment holding that number), else by `label`
 * (Apple's shipping mail lists its items): the order's one shipment with that label, or the
 * order's only shipment — never one holding another tracking number (another package).
 * `status` applies to every shipment listed.
 */
export const purchaseShipmentsKind = defineIngestKind({
  kind: "purchase.shipments",
  schema_version: 1,
  description: "A store's or a courier's mail about goods bought online: delivery days, carrier, shipped, delivered.",
  ref: "document",
  payload: z
    .object({
      store: z.enum(PURCHASE_STORES),
      /** Who wrote the mail: the store (`store_mail`) or the courier delivering for it (`courier_mail`). */
      source: z.enum(["store_mail", "courier_mail"]),
      /** As the store prints it; null on a courier mail (it prints its own form). */
      order_ref: text.nullable(),
      order_key: z.string().regex(/^[A-Za-z0-9]+$/, "order_key holds letters and digits only"),
      /** The day the order was placed (Chile), when the mail prints it; null on a courier mail. */
      ordered_on: day.nullable(),
      /** When the mail was sent, Chile wall clock `YYYY-MM-DD HH:MM`. */
      sent_at_chile: z.string().regex(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/),
      shipments: z
        .array(
          z
            .object({
              shipment_ref: text.nullable(),
              /** What is in it, for humans («HomePod mini 2 – Color medianoche»). */
              label: text.max(200).nullable(),
              date: deliveryDateSchema.nullable(),
              carrier: z.enum(CARRIER_SLUGS).nullable(),
              /** The carrier's name as printed, when the mail names one the app has no reader for. */
              carrier_printed: text.max(120).nullable(),
              tracking_ref: z.string().regex(/^[A-Za-z0-9-]{4,40}$/).nullable(),
            })
            .strict()
            .refine((s) => s.shipment_ref != null || s.label != null, { message: "a shipment is named by its ref or its label" })
            .refine((s) => s.carrier == null || s.tracking_ref != null, { message: "a carrier comes with its tracking number" })
        )
        .min(1),
      status: z.enum(["shipped", "delivered", "cancelled"]).nullable(),
    })
    .strict()
    .refine((p) => p.source === "courier_mail" || p.order_ref != null, { message: "a store mail states its order number" })
    .refine((p) => p.source === "store_mail" || p.ordered_on == null, { message: "a courier mail does not state the order's day" }),
});

export type PurchaseShipmentsPayload = z.infer<typeof purchaseShipmentsKind.payload>;

/** `details` of an applied `purchase.shipments`. */
export type PurchaseShipmentsApplyDetails = {
  /** Null when the order is not on file yet (a courier mail before the store's): answered with `retry`. */
  order_id: number | null;
  /** Each shipment the mail named, with what the mail did to it. */
  shipments: { shipment_id: number; created: boolean; reading: boolean; state: string }[];
  detail: string;
};
