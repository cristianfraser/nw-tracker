import { z } from "zod";
import { chileSecondSchema, compareDecimals, decimalTextSchema, isoDateSchema, subtractDecimals } from "../formats/index.js";
import { defineIngestKind } from "../defineKind.js";

/**
 * The whole history of an account at a crypto exchange: what was executed, never what was rejected. Each event
 * states what moved, in exact units; a feeder that cannot state something leaves it null and never estimates it.
 * Two routes feed it, the site's files and the exchange's API: only the API states a send's `network_fee`, and the two
 * name one trade by different ids.
 */

/** The coins the app prices (`COINS`, `server/src/exchangeHistoryApply.ts`). */
export const EXCHANGE_COINS = ["btc", "eth"] as const;
export type ExchangeCoin = (typeof EXCHANGE_COINS)[number];

const positive = decimalTextSchema.refine((t) => /[1-9]/.test(t), { message: "must be above zero" });
const coin = z.enum(EXCHANGE_COINS);
const pesos = z.literal("clp"); // convention-ok: the wallet of the one exchange read is in pesos
const asset = z.enum(["clp", ...EXCHANGE_COINS]); // convention-ok: the wallet of the one exchange read is in pesos
const leg = z.object({ asset, amount: positive }).strict();

const tradeSchema = z
  .object({
    type: z.literal("trade"),
    /** Chile wall clock. */
    at: chileSecondSchema,
    /** The id of the trade in the document that states it: another route may name the same trade otherwise. */
    trade_id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
    /** The coin bought or sold; in a swap, the one bought. */
    coin,
    /** The units of the order, before any commission charged in the coin. */
    units: positive,
    price: positive,
    price_currency: z.enum(["clp", "btc"]), // convention-ok: the exchange's two quote currencies
    fee: decimalTextSchema,
    fee_currency: asset,
    /** What left and what entered the account, commission included. */
    paid: leg,
    received: leg,
  })
  .strict()
  .superRefine((t, ctx) => {
    const fail = (message: string) => ctx.addIssue({ code: "custom", message: `trade ${t.trade_id}: ${message}` });
    const bought = t.received.asset === t.coin;
    if (t.paid.asset === t.received.asset) return fail("pays and receives the same asset");
    if (!bought && (t.paid.asset !== t.coin || t.received.asset !== "clp")) return fail(`moves no ${t.coin} against pesos`); // convention-ok: a sale pays pesos
    if (t.price_currency !== (bought ? t.paid.asset : t.received.asset)) return fail("is priced in another currency than it settles in");
    if (t.fee_currency !== t.coin && t.fee_currency !== "clp") return fail(`has a commission in ${t.fee_currency}`); // convention-ok: a commission is in the coin or in pesos
    if (t.fee_currency !== t.coin && t.paid.asset !== "clp" && t.received.asset !== "clp") return fail("has a commission in pesos and moves none"); // convention-ok: as above
    if (!bought) {
      if (compareDecimals(t.paid.amount, t.units) !== 0) fail("sells other units than its order's");
      return;
    }
    if (compareDecimals(t.fee_currency === t.coin ? t.fee : "0", t.units) >= 0) return fail("costs more than it buys");
    const net = t.fee_currency === t.coin ? subtractDecimals(t.units, t.fee) : t.units;
    if (compareDecimals(t.received.amount, net) !== 0) fail("receives other units than its order's less the commission");
  });

/** Money that arrived from a bank account. */
const cashDepositSchema = z
  .object({
    type: z.literal("cash_deposit"),
    day: isoDateSchema,
    amount: z.number().int().positive(),
    currency: pesos,
  })
  .strict();

/** Money that left to a bank account. */
const cashWithdrawalSchema = cashDepositSchema.extend({ type: z.literal("cash_withdrawal") });

const coinSendSchema = z
  .object({
    type: z.literal("coin_send"),
    day: isoDateSchema,
    coin,
    /** What was sent, without the network fee. */
    units: positive,
    /** What the exchange charged on top, in the coin; null: not stated. */
    network_fee: decimalTextSchema.nullable(),
  })
  .strict();

const coinReceiveSchema = z.object({ type: z.literal("coin_receive"), day: isoDateSchema, coin, units: positive }).strict();

export const exchangeEventSchema = z.union([tradeSchema, cashDepositSchema, cashWithdrawalSchema, coinSendSchema, coinReceiveSchema]);
export type ExchangeEvent = z.infer<typeof exchangeEventSchema>;
export type ExchangeTrade = z.infer<typeof tradeSchema>;

export const exchangeAccountHistoryKind = defineIngestKind({
  kind: "exchange.account_history",
  schema_version: 1,
  description: "The whole executed history of an account at a crypto exchange: trades, money and coins in and out.",
  ref: "read",
  payload: z
    .object({
      exchange: z.enum(["buda"]),
      /** In the order they happened; two of one day whose order is not stated, in the feeder's. */
      events: z.array(exchangeEventSchema).min(1),
      /** What the feeder could not state whole, as far as it knows it: looked for on file, never written. Left out when empty. */
      held: z.array(exchangeEventSchema).min(1).optional(),
      /**
       * Set by a scheduled read of the API: nothing is written while the accounts hold movements of another origin and no
       * person has applied this route once (`waiting_for_first_apply`).
       */
      unattended: z.literal(true).optional(),
    })
    .strict()
    .superRefine((p, ctx) => {
      const seen = new Set<string>();
      for (const e of p.events) {
        if (e.type !== "trade") continue;
        if (seen.has(e.trade_id)) ctx.addIssue({ code: "custom", message: `trade ${e.trade_id} is listed twice` });
        seen.add(e.trade_id);
      }
    }),
});

export type ExchangeAccountHistoryPayload = z.infer<typeof exchangeAccountHistoryKind.payload>;

type EventFacts = { day: string; type: ExchangeEvent["type"]; asset: "clp" | ExchangeCoin; amount: string }; // convention-ok: the wallet of the one exchange read is in pesos

type FeeOfSend = { day: string; coin: ExchangeCoin; units: string; fee: string };

/** `details` of an applied `exchange.account_history`. */
export type ExchangeAccountHistoryApplyDetails = {
  /** The accounts this send created, by name. */
  accounts_created: string[];
  /** The movements written, by account name and kind. */
  written: Record<string, Record<string, number>>;
  /** Events whose movements were on file already. */
  on_file: number;
  /** Which of the payload's `held` are on file, by their place there; left out when it has none. */
  held_on_file?: number[];
  /** Nothing was read nor written: a scheduled send of the API's route, which a person has to apply once here first. */
  waiting_for_first_apply?: true;
  /** The events written, as stated: what a person reads in a dry run. */
  new_events: EventFacts[];
  /** The network fees written beside a send that was on file. */
  fees_added: FeeOfSend[];
  /** Trades on file with other units or pesos than the history states, and sends (no `trade_id`) with another network fee: left as they are. */
  differing: { trade_id: string | null; day: string; coin: ExchangeCoin; on_file: string; stated: string }[];
  /** What the history leaves open, and nobody answered. */
  gaps: {
    /** Sends with no network fee stated: the balance is over by it. */
    sends_without_fee: { day: string; coin: ExchangeCoin; units: string }[];
    /** Coins that arrived with no cost: a purchase elsewhere, or coins sent before that came back. */
    receives_without_cost: { day: string; coin: ExchangeCoin; units: string }[];
    /** Events a row on file may be, or not: nothing was written for them until a person settles which. */
    unclear: EventFacts[];
    /** Sends on file whose stated fee no row says, and that may be there in another form: a person settles it. */
    fees_unsettled: FeeOfSend[];
  };
};
