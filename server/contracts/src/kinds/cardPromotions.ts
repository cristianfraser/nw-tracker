import { z } from "zod";
import { defineIngestKind } from "../defineKind.js";

const day = z.iso.date();

/**
 * One read of a bank's «N cuotas sin interés en todo» promotion page (docs/history/santander-promos-calendar-plan.md):
 * what the page says now, or `promo: null` when it names no promotion (none yet, or the last one
 * has ended). A read with no promo writes nothing: a promotion is never deleted when a read misses
 * it. `raw_text` is the validity sentence as printed (provenance and the identity of a re-read);
 * dates are Chile days, inclusive.
 */
export const cardPromotionsKind = defineIngestKind({
  kind: "card.promotions",
  schema_version: 1,
  description: "A bank's «cuotas sin interés en todo» promotion page, read.",
  ref: "read",
  payload: z
    .object({
      issuer: z.literal("santander"),
      /** When the reader asked, ISO UTC. */
      read_at: z.iso.datetime(),
      /** The bank's page; https only (a `javascript:` or `data:` URL must never reach a link). */
      source_url: z.url({ protocol: /^https$/ }),
      promo: z
        .object({
          /** The heading as printed, e.g. «3 CUOTAS SIN INTERÉS EN TODO». */
          title: z.string().trim().min(1).max(300),
          installments: z.number().int().min(2).max(60),
          /** Null when the page states only its end. */
          valid_from: day.nullable(),
          valid_until: day,
          raw_text: z.string().trim().min(1).max(500),
        })
        .strict()
        .refine((p) => p.valid_from == null || p.valid_from <= p.valid_until, { message: "valid_from is after valid_until" })
        .nullable(),
    })
    .strict(),
});

export type CardPromotionsPayload = z.infer<typeof cardPromotionsKind.payload>;
export type CardPromotionRead = NonNullable<CardPromotionsPayload["promo"]>;

/** `details` of an applied `card.promotions`. */
export type CardPromotionsApplyDetails = {
  /** What the read did: a new row, an update of a re-read promotion, or nothing (no promotion on the page). */
  outcome: "inserted" | "seen" | "none";
  promotion_id: number | null;
};
