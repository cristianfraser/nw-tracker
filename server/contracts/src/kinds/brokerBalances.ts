import { z } from "zod";
import { hasAtMostCents, currencyCodeSchema, type CurrencyCode } from "../formats/index.js";
import { defineIngestKind } from "../defineKind.js";

/** A stated money figure: pesos whole, dollars to the cent (the broker's own rounding). */
const statedAmountSchema = z.number().refine(hasAtMostCents, { message: "an amount has at most two decimals" });

export const brokerBalanceSchema = z
  .object({
    currency: currencyCodeSchema,
    /** The cash the broker states the account holds in this currency: what the ledger must equal. */
    cash: statedAmountSchema,
    /**
     * Every figure the broker states beside it, by the broker's own field name (provenance: which
     * one the cash ledger follows is an observation, and these let a person compare the others).
     */
    stated: z.record(z.string().regex(/^[a-z][a-z0-9_]*$/), statedAmountSchema),
    /** When the broker says the figure was last updated, if it says (ISO with offset). */
    stated_at: z.iso.datetime({ offset: true }).nullable(),
  })
  .strict();

export type BrokerBalance = z.infer<typeof brokerBalanceSchema>;

/**
 * The brokers whose stated cash is held to a cash ledger: each has a `broker_cash`
 * `<broker>|<currency>` account. IBKR has no feeder in the app yet; its reads and list compares are
 * the demo's (docs/demo-triage-plan.md §3).
 */
export const CASH_CHECKED_BROKERS = ["fintual", "racional", "ibkr"] as const;
export type CashCheckedBroker = (typeof CASH_CHECKED_BROKERS)[number];

/**
 * The cash a broker states the account holds right now, per currency (Fintual's dollar wallet and
 * peso balance, Racional's dollar cash). A statement of fact read after the broker's movements were
 * imported in the same run: the server records it and checks it against the broker's cash ledger.
 * Broker-neutral: a feeder for any broker sends the same shape.
 */
export const brokerBalancesKind = defineIngestKind({
  kind: "broker.balances",
  schema_version: 1,
  description: "The cash a broker states the account holds, per currency, at one moment.",
  ref: "read",
  payload: z
    .object({
      broker: z.enum(CASH_CHECKED_BROKERS),
      read_at: z.iso.datetime({ offset: true }),
      balances: z
        .array(brokerBalanceSchema)
        .min(1)
        .refine((bs) => new Set(bs.map((b) => b.currency)).size === bs.length, { message: "a currency is listed twice" }),
    })
    .strict(),
});

export type BrokerBalancesPayload = z.infer<typeof brokerBalancesKind.payload>;

/** One currency's verdict in an applied `broker.balances`. */
export type BrokerBalanceVerdict = {
  currency: CurrencyCode;
  account_id: number;
  account_name: string;
  /** The broker's figure and the ledger's, in the currency, to its coin. */
  broker_cash: number;
  ledger_cash: number;
  /** ledger − broker. */
  diff: number;
  status: "ok" | "mismatch";
  /** Reads in a row (this one included) that found this same difference; 0 when ok. */
  streak: number;
  /** A notification was raised by this read (the difference stood for two reads). */
  notified: boolean;
  /** Open notifications of this account and currency this agreeing read resolved. */
  resolved: number;
  /**
   * Whether the broker's movement list was compared since this difference first appeared: the
   * feeder reads the list while a mismatch says false (a pending order can postpone it).
   */
  list_compared: boolean;
  /**
   * Withdrawals requested in this currency whose wire is not booked yet: the ledger books one only
   * when its wire lands, so it may explain a difference (named, never subtracted).
   */
  open_withdrawals: { requested_at: string; gross_amount: number; due_on: string }[];
  /** The verdict as one line, for the feeder's output. */
  line: string;
};

/** `details` of an applied `broker.balances`. */
export type BrokerBalancesApplyDetails = {
  broker: CashCheckedBroker;
  verdicts: BrokerBalanceVerdict[];
};
