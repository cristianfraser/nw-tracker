import { z } from "zod";
import { defineIngestKind } from "../defineKind.js";

/** One line a broker states the account holds: its symbol and the shares, as the broker prints them. */
export const brokerHoldingSchema = z
  .object({
    /** The symbol as the broker prints it (a US line's ticker): the `broker.positions` rule. */
    symbol: z.string().regex(/^[A-Z0-9][A-Z0-9.\-]{0,14}$/),
    /** Decimal string, as the broker states it (not capped: the server compares within its tolerance). */
    shares: z.string().regex(/^\d+(\.\d+)?$/),
  })
  .strict();

export type BrokerHolding = z.infer<typeof brokerHoldingSchema>;

/** The holdings of one read: no symbol twice (an empty list says the broker holds nothing). */
export const brokerHoldingsListSchema = z
  .array(brokerHoldingSchema)
  .max(500)
  .refine((hs) => new Set(hs.map((h) => h.symbol)).size === hs.length, { message: "a symbol is listed twice" });

/**
 * The shares a broker states the account holds right now, per symbol — the shares twin of
 * `broker.balances`. Read after the broker's movements were imported in the same run (unlike
 * `broker.positions`, which is read before the mails to register symbols and is never judged): the
 * server records it and holds each symbol to the app's units of that stock traded against the
 * broker's cash. Broker-neutral: a feeder for any broker sends the same shape.
 */
export const brokerHoldingsKind = defineIngestKind({
  kind: "broker.holdings",
  schema_version: 1,
  description: "The shares a broker states the account holds, per symbol, at one moment, after its movements were imported.",
  ref: "read",
  payload: z
    .object({
      broker: z.enum(["fintual", "racional"]),
      read_at: z.iso.datetime({ offset: true }),
      holdings: brokerHoldingsListSchema,
    })
    .strict(),
});

export type BrokerHoldingsPayload = z.infer<typeof brokerHoldingsKind.payload>;

/** One symbol's verdict in an applied `broker.holdings`. */
export type BrokerHoldingVerdict = {
  symbol: string;
  /** The stock account that holds the symbol at this broker; null when none does. */
  account_id: number | null;
  account_name: string | null;
  /** The broker's shares (0 when the app holds units the broker does not list) and the app's units at this broker. */
  broker_shares: number;
  app_units: number;
  /** app − broker, rounded to 9 decimals. */
  diff: number;
  status: "ok" | "mismatch";
  /** Reads in a row (this one included) that found this same difference; 0 when ok. */
  streak: number;
  /** A notification was raised by this read (the difference stood for two reads). */
  notified: boolean;
  /** Open notifications of this symbol this agreeing read resolved. */
  resolved: number;
  /**
   * Whether the broker's movement list was compared since this difference first appeared: the
   * feeder reads the list while a mismatch says false (a pending order can postpone it).
   */
  list_compared: boolean;
  /** A whole ratio between the two figures (broker ÷ app, e.g. 2 or 0.5): a split not recorded? A hint only. */
  split_ratio: number | null;
  /** The verdict as one line, for the feeder's output. */
  line: string;
};

/** `details` of an applied `broker.holdings`. */
export type BrokerHoldingsApplyDetails = {
  broker: "fintual" | "racional";
  verdicts: BrokerHoldingVerdict[];
};
