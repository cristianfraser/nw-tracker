import { z } from "zod";
import { defineIngestKind } from "../defineKind.js";

/**
 * Every asset a broker offers, as its own search lists them: the broker's id for the asset, the
 * symbol and the name it gives it. The server keeps the broker's name → symbol pairs
 * (`broker_catalog_assets`), so a notification that names a company the account does not hold
 * (a line already sold, a positions read that failed) still resolves to the symbol the broker uses.
 * Read whole, about monthly (Fintual's catalog was 15 181 assets on 2026-12-21).
 */
export const brokerCatalogKind = defineIngestKind({
  kind: "broker.catalog",
  schema_version: 1,
  description: "Every asset a broker offers: its id, symbol and name.",
  ref: "read",
  payload: z
    .object({
      broker: z.enum(["fintual"]),
      read_at: z.iso.datetime({ offset: true }),
      assets: z
        .array(
          z
            .object({
              /** The broker's own id for the asset (Fintual's `ProviderAsset` id). */
              broker_id: z.string().regex(/^\d{1,12}$/),
              /** The symbol as the broker prints it. */
              symbol: z.string().regex(/^[A-Z0-9][A-Z0-9.\-]{0,14}$/),
              name: z.string().trim().min(1).max(300),
              /** Whether the broker sells it today. */
              buyable: z.boolean(),
            })
            .strict()
        )
        .min(1)
        .max(100_000)
        .refine((as) => new Set(as.map((a) => a.symbol)).size === as.length, { message: "a symbol is listed twice" })
        .refine((as) => new Set(as.map((a) => a.broker_id)).size === as.length, { message: "a broker id is listed twice" }),
    })
    .strict(),
});

export type BrokerCatalogPayload = z.infer<typeof brokerCatalogKind.payload>;

/** `details` of an applied `broker.catalog`. */
export type BrokerCatalogApplyDetails = {
  broker: "fintual";
  assets: number;
  /** Symbols this broker's catalog had never listed before this read. */
  new_symbols: number;
  /** Symbols whose name changed since the previous read. */
  renamed: number;
  /** Stored symbols this read did not list (kept: a name stays evidence of its symbol). */
  not_listed: number;
};
