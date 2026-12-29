import { z } from "zod";
import { currencyCodeSchema } from "../formats/index.js";
import { defineIngestKind } from "../defineKind.js";

/** One executed trade of the broker's own list: which ticker, and the figures its mail prints too. */
export const brokerListedTradeSchema = z
  .object({
    /** The broker's id for the trade. */
    list_id: z.string().min(1).max(256),
    kind: z.enum(["buy", "sell"]),
    ticker: z.string().regex(/^[A-Z][A-Z0-9.]{0,9}$/),
    /** The Chile day it was executed. */
    occurred_on: z.iso.date(),
    amount: z.number().positive(),
    currency: currencyCodeSchema,
    /** Shares of the whole fill, as a decimal string. */
    units: z.string().regex(/^\d+(?:\.\d+)?$/),
  })
  .strict();

/**
 * Every executed trade a broker lists, as evidence of which ticker a trade mail's company name is
 * (`brokerListedTrades.ts`). It books nothing and compares nothing, so unlike the wallet list of
 * `broker.movements` it need not add up to a balance: it is sent also while an order is open.
 */
export const brokerListedTradesKind = defineIngestKind({
  kind: "broker.listed_trades",
  schema_version: 1,
  description: "Every executed trade a broker lists, with its ticker.",
  ref: "read",
  payload: z
    .object({
      broker: z.enum(["fintual"]),
      read_at: z.iso.datetime({ offset: true }),
      trades: z.array(brokerListedTradeSchema),
    })
    .strict()
    .refine((p) => new Set(p.trades.map((t) => t.list_id)).size === p.trades.length, { message: "a trade is listed twice" }),
});

export type BrokerListedTradesPayload = z.infer<typeof brokerListedTradesKind.payload>;

/** `details` of an applied `broker.listed_trades`. */
export type BrokerListedTradesApplyDetails = { broker: BrokerListedTradesPayload["broker"]; trades: number; new_trades: number };
