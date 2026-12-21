import { z } from "zod";
import { defineIngestKind } from "../defineKind.js";

/**
 * Every asset a broker offers, as its own search lists them: the broker's id for the asset, the
 * symbol and the name it gives it. The server keeps the broker's name → symbol pairs
 * (`broker_catalog_assets`), so a notification that names a company the account does not hold
 * (a line already sold, a positions read that failed) still resolves to the symbol the broker uses.
 * Read whole, about monthly (on 2026-12-21: Fintual 15 181 assets, Racional 11 321).
 *
 * `asset_type` and `market` are what Racional's search states for each asset; Fintual's states
 * neither (both absent). Optional by the skew rule: an older feeder sends neither.
 */
export const BROKER_CATALOG_BROKERS = ["fintual", "racional"] as const;
export type BrokerCatalogBroker = (typeof BROKER_CATALOG_BROKERS)[number];

/** Racional's asset types as its search prints them. */
export const BROKER_CATALOG_ASSET_TYPES = ["EQUITY", "ETF", "ADR", "ETN"] as const;
/** The market an asset trades on, as Racional states it: a US exchange or the Bolsa de Santiago. */
export const BROKER_CATALOG_MARKETS = ["US", "CL"] as const;

export const brokerCatalogKind = defineIngestKind({
  kind: "broker.catalog",
  schema_version: 1,
  description: "Every asset a broker offers: its id, symbol and name.",
  ref: "read",
  payload: z
    .object({
      broker: z.enum(BROKER_CATALOG_BROKERS),
      read_at: z.iso.datetime({ offset: true }),
      assets: z
        .array(
          z
            .object({
              /** The broker's own id for the asset (Fintual's `ProviderAsset` id; Racional's id is the symbol). */
              broker_id: z.string().regex(/^[A-Za-z0-9.\-]{1,20}$/),
              /** The symbol as the broker prints it. */
              symbol: z.string().regex(/^[A-Z0-9][A-Z0-9.\-]{0,14}$/),
              name: z.string().trim().min(1).max(300),
              /** Whether the broker sells it today (Racional's search lists only what it sells). */
              buyable: z.boolean(),
              asset_type: z.enum(BROKER_CATALOG_ASSET_TYPES).optional(),
              market: z.enum(BROKER_CATALOG_MARKETS).optional(),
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
  broker: BrokerCatalogBroker;
  assets: number;
  /** Symbols this broker's catalog had never listed before this read. */
  new_symbols: number;
  /** Symbols whose name changed since the previous read. */
  renamed: number;
  /** Stored symbols this read did not list (kept: a name stays evidence of its symbol). */
  not_listed: number;
};
