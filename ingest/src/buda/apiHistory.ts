/**
 * Buda's history as its API states it, read into the same `exchange.account_history` payload as the site's files
 * (`history.ts`): orders, quick orders («precio reservado»), deposits and withdrawals of every market and currency.
 *
 * - Only what is settled is an event: a pending one enters on the run after it settles, and one refused never does. A state
 *   the documentation does not name fails.
 * - A trade is named `order-<id>` or `quick-<id>`: the two count apart, and neither may be the id the site's panel shows. The
 *   server knows a trade on file by its facts (`exchangeHistoryRecognition.ts`).
 * - An event with a fee waits until a balance proves how it reads (`feeReadings.ts`).
 * - What the app cannot state (another coin, a sale for bitcoin, a commission where none is expected, an item that is not as
 *   documented) is held by name, and what it moved still counts in the balance where that is known: the balance then
 *   says whether the rest is right without it.
 */
import { addDecimals, compareDecimals, decimalTextSchema, divideDecimals, exchangeEventSchema, subtractDecimals, type ExchangeAccountHistoryPayload, type ExchangeEvent } from "nw-tracker-contracts";
import { z } from "zod";
import type { BudaOddItem, BudaReader } from "./apiClient.js";
import { BudaUnreadableError, budaPayload, coinOf, exchangeTrade, isCoin, type BudaTrade } from "./events.js";
import { readFees, splitFee, type BalanceMove, type FeeQuestion, type FeeVerdict } from "./feeReadings.js";

const currencySchema = z.string().regex(/^[A-Za-z0-9]{2,10}$/).transform((c) => c.toLowerCase());
const moneySchema = z.tuple([decimalTextSchema, currencySchema]).transform(([amount, currency]) => ({ amount, currency }));
const instantSchema = z.iso.datetime();

const marketSchema = z.object({ id: z.string().regex(/^[A-Za-z0-9]+-[A-Za-z0-9]+$/), base_currency: currencySchema, quote_currency: currencySchema });
const balanceSchema = z.object({ id: currencySchema, amount: moneySchema });
const orderSchema = z.object({
  id: z.number().int(),
  type: z.enum(["Bid", "Ask"]),
  state: z.enum(["received", "pending", "active", "traded", "canceled", "canceled_and_traded", "unprepared"]),
  created_at: instantSchema,
  traded_amount: moneySchema,
  total_exchanged: moneySchema,
  paid_fee: moneySchema,
});
const quickOrderSchema = z.object({
  id: z.number().int(),
  order_type: z.enum(["bid", "ask"]),
  state: z.enum(["quoted", "prepared", "funded", "trading", "confirmed", "rejected"]),
  base_currency: currencySchema,
  quote_currency: currencySchema,
  base_amount: moneySchema,
  quote_amount: moneySchema,
  fee: moneySchema,
  quotation_incomplete: z.boolean(),
  trade_order_id: z.number().int().nullable(),
  created_at: instantSchema,
});
const transferSchema = z.object({
  id: z.union([z.string().min(1), z.number().int()]),
  created_at: instantSchema,
  amount: moneySchema,
  fee: moneySchema,
  state: z.enum(["pending_confirmation", "confirmed", "rejected", "retained"]),
});
type Market = z.output<typeof marketSchema>;
type Order = z.output<typeof orderSchema> & { market: Market };
type QuickOrder = z.output<typeof quickOrderSchema>;
type Transfer = z.output<typeof transferSchema> & { currency: string; side: "deposit" | "withdrawal" };

export type BudaAccount = { orders: Order[]; quickOrders: QuickOrder[]; transfers: Transfer[]; odd: BudaOddItem[]; /** The lists Buda did not give. */ unserved: string[]; balances: Map<string, string>; /** Currencies whose balance changed while the account was read. */ changed: Set<string> };

async function readBalances(reader: BudaReader): Promise<Map<string, string>> {
  const { balances } = await reader.one("balances", z.object({ balances: z.array(balanceSchema) }));
  return new Map(balances.map((b) => [b.id, b.amount.amount]));
}

export async function readBudaAccount(reader: BudaReader): Promise<BudaAccount> {
  const before = await readBalances(reader);
  const { markets } = await reader.one("markets", z.object({ markets: z.array(marketSchema).min(1) }));
  const odd: BudaOddItem[] = [];
  const unserved: string[] = [];
  const list = async <S extends z.ZodType>(endpoint: string, name: string, schema: S): Promise<z.output<S>[]> => {
    const read = await reader.all(endpoint, name, schema);
    odd.push(...read.odd);
    if (read.unserved !== null) unserved.push(`${endpoint} (HTTP ${read.unserved})`);
    return read.items;
  };
  const orders: Order[] = [];
  for (const market of markets) orders.push(...(await list(`markets/${market.id.toLowerCase()}/orders`, "orders", orderSchema)).map((o) => ({ ...o, market })));
  const quickOrders = await list("reserved_price_orders", "reserved_price_orders", quickOrderSchema);
  const transfers: Transfer[] = [];
  for (const currency of before.keys()) {
    for (const side of ["deposit", "withdrawal"] as const) {
      transfers.push(...(await list(`currencies/${currency}/${side}s`, `${side}s`, transferSchema)).map((t) => ({ ...t, currency, side })));
    }
  }
  const balances = await readBalances(reader);
  return { orders, quickOrders, transfers, odd, unserved, balances, changed: new Set([...balances].filter(([c, amount]) => before.get(c) !== amount).map(([c]) => c)) };
}

const CHILE_CLOCK = new Intl.DateTimeFormat("sv-SE", { timeZone: "America/Santiago", dateStyle: "short", timeStyle: "medium" });
/** An instant as the wall clock of Chile, which the site shows: «2031-03-09 13:02:03». */
const chileSecond = (instant: string): string => CHILE_CLOCK.format(new Date(instant));

const isZero = (amount: string): boolean => compareDecimals(amount, "0") === 0;
const PESOS = "clp"; // convention-ok: the wallet of the exchange is in pesos

const dayOf = (instant: string): string => chileSecond(instant).slice(0, 10);

/** An event with what it did to the balances. `question`: what must be answered before it is stated; null: nothing. */
type Stated = { what: string; day: string; moves: BalanceMove[]; question: FeeQuestion | null; event: (readings: FeeVerdict["readings"]) => ExchangeEvent };

function readingOf(readings: FeeVerdict["readings"], question: FeeQuestion, fee: string) {
  const reading = readings[question];
  // Without a fee both readings are one.
  if (reading === undefined && !isZero(fee)) throw new Error(`the fee of a ${question} is read before its question is answered`);
  return reading ?? "on_top";
}

/** `traded` is what `tradedUnits` coins were worth, commissions aside: their price. */
function tradeEvent(t: Omit<BudaTrade, "price" | "priceCurrency"> & { quote: string; traded: string; tradedUnits: string }, where: string): ExchangeEvent {
  if (t.quote !== PESOS && t.quote !== "btc") throw new BudaUnreadableError(`${where}: priced in ${t.quote}, which the app does not read`);
  if (t.side === "sell" && t.quote !== PESOS) throw new BudaUnreadableError(`${where}: a sale priced in ${t.quote} is not read yet`);
  if (isZero(t.tradedUnits) || isZero(t.quoteMoved)) throw new BudaUnreadableError(`${where}: a trade that moved nothing on one side`);
  const inPesos = t.quote === PESOS;
  const { quote, traded, tradedUnits, ...trade } = t;
  return exchangeTrade({ ...trade, priceCurrency: quote, price: divideDecimals(traded, tradedUnits, inPesos ? 0 : 8), quoteMoved: inPesos ? divideDecimals(t.quoteMoved, "1", 0) : t.quoteMoved }, where);
}

const sideOf = (bid: boolean, quote: string): BudaTrade["side"] => (bid ? (quote === PESOS ? "buy" : "swap") : "sell");

function feeCurrencyOf(currency: string, where: string): BudaTrade["feeCurrency"] {
  return currency === PESOS ? "clp" : coinOf(currency, where); // convention-ok: Buda charges in the coin or in pesos
}

function expectCurrency(money: { currency: string }, currency: string, where: string): void {
  if (money.currency !== currency) throw new BudaUnreadableError(`${where}: an amount in ${money.currency}, not in ${currency}`);
}

/** An order as far as it was executed: one still open moved the balance too, and is an event once it ends. */
function orderStated(o: Order): Stated {
  const where = `Buda order ${o.id}`;
  const { base_currency: base, quote_currency: quote } = o.market;
  expectCurrency(o.traded_amount, base, where);
  expectCurrency(o.total_exchanged, quote, where);
  const [units, total, fee] = [o.traded_amount.amount, o.total_exchanged.amount, o.paid_fee.amount];
  const bid = o.type === "Bid";
  const [gives, gets] = bid ? [{ currency: quote, amount: total }, { currency: base, amount: units }] : [{ currency: base, amount: units }, { currency: quote, amount: total }];
  const question = isZero(fee) ? null : bid ? "order_buy" : "order_sell";
  const moves: BalanceMove[] = [{ side: "out", ...gives }, { side: "in", ...gets }];
  if (question) {
    const { currency } = o.paid_fee;
    if (currency !== base && currency !== quote) throw new BudaUnreadableError(`${where}: a commission in ${currency}`);
    // Nothing moved but the commission, if it is not in the amounts already.
    moves.push({ side: "out", currency, amount: "0", fee: { question, amount: fee } });
  }
  return {
    what: where,
    day: dayOf(o.created_at),
    moves,
    question,
    event: (readings) => {
      if (question && readingOf(readings, question, fee) !== "on_top") throw new BudaUnreadableError(`${where}: the balance reads its commission as part of its amounts, against the documentation's example`);
      const feeInQuote = o.paid_fee.currency === quote;
      if (!bid && !feeInQuote && !isZero(fee)) throw new BudaUnreadableError(`${where}: a sale with its commission in ${o.paid_fee.currency} is not read yet`);
      if (feeInQuote && !bid && compareDecimals(fee, total) >= 0) throw new BudaUnreadableError(`${where}: a commission as large as what it is of`);
      const quoteMoved = !feeInQuote ? total : bid ? addDecimals(total, fee) : subtractDecimals(total, fee);
      return tradeEvent(
        { id: `order-${o.id}`, side: sideOf(bid, quote), coin: coinOf(base, where), units, traded: total, tradedUnits: units, quote, fee, feeCurrency: feeCurrencyOf(o.paid_fee.currency, where), at: chileSecond(o.created_at), quoteMoved },
        where
      );
    },
  };
}

function quickOrderStated(q: QuickOrder): Stated {
  const where = `Buda quick order ${q.id}`;
  const { base_currency: base, quote_currency: quote } = q;
  const bid = q.order_type === "bid";
  expectCurrency(q.base_amount, base, where);
  expectCurrency(q.quote_amount, quote, where);
  expectCurrency(q.fee, bid ? quote : base, where);
  if (q.quotation_incomplete) throw new BudaUnreadableError(`${where}: done and quoted for a part of its amount, so what it moved is not known`);
  const question = bid ? "quick_buy" : "quick_sell";
  const [gives, gets] = bid ? [q.quote_amount, q.base_amount] : [q.base_amount, q.quote_amount];
  const fee = q.fee.amount;
  return {
    what: where,
    day: dayOf(q.created_at),
    moves: [{ side: "out", ...gives, ...(isZero(fee) ? {} : { fee: { question, amount: fee } }) }, { side: "in", ...gets }],
    question: isZero(fee) ? null : question,
    event: (readings) => {
      const { net, total } = splitFee(gives.amount, fee, readingOf(readings, question, fee));
      const trade = { id: `quick-${q.id}`, side: sideOf(bid, quote), coin: coinOf(base, where), quote, fee, feeCurrency: feeCurrencyOf(q.fee.currency, where), at: chileSecond(q.created_at) } as const;
      // A sale's commission was taken from its coins before they were traded.
      return bid
        ? tradeEvent({ ...trade, units: gets.amount, traded: net, tradedUnits: gets.amount, quoteMoved: total }, where)
        : tradeEvent({ ...trade, units: total, traded: gets.amount, tradedUnits: net, quoteMoved: gets.amount }, where);
    },
  };
}

function transferStated(t: Transfer): Stated {
  const where = `Buda ${t.side} of ${t.currency} ${t.id}`;
  expectCurrency(t.amount, t.currency, where);
  expectCurrency(t.fee, t.currency, where);
  const { amount } = t.amount;
  const fee = t.fee.amount;
  const sendsCoins = t.side === "withdrawal" && isCoin(t.currency);
  const day = dayOf(t.created_at);
  return {
    what: where,
    day,
    moves: [{ side: t.side === "deposit" ? "in" : "out", currency: t.currency, amount, ...(isZero(fee) || !sendsCoins ? {} : { fee: { question: "withdrawal", amount: fee } }) }],
    question: isZero(fee) || !sendsCoins ? null : "withdrawal",
    event: (readings) => {
      if (!isZero(fee) && !sendsCoins) throw new BudaUnreadableError(`${where}: it has a fee, and the app has no place for one there`);
      if (t.currency === PESOS) {
        const pesos = Number(amount);
        if (!Number.isSafeInteger(pesos)) throw new BudaUnreadableError(`${where}: not a whole number of pesos`);
        return { type: t.side === "deposit" ? "cash_deposit" : "cash_withdrawal", day, amount: pesos, currency: "clp" }; // convention-ok: the wallet of the exchange is in pesos
      }
      const coin = coinOf(t.currency, where);
      if (t.side === "deposit") return { type: "coin_receive", day, coin, units: amount };
      return { type: "coin_send", day, coin, units: splitFee(amount, fee, readingOf(readings, "withdrawal", fee)).net, network_fee: fee };
    },
  };
}

export type BudaApiHistory = {
  /** Null when nothing is settled, or nothing that can be stated yet. */
  payload: ExchangeAccountHistoryPayload | null;
  /** Not settled yet, or settled and waiting for the balance to stand still: a later run takes them. */
  pending: string[];
  /** Left out for good by the exchange. */
  rejected: number;
  /** Kept back by Buda, which may never settle. */
  retained: string[];
  /** Settled, or not readable at all, and not stated. `day` is null where the item states none. */
  held: { what: string; day: string | null; why: string }[];
  unserved: string[];
  /** The currencies whose balance stood still while it was read: what is said of the others waits. */
  still: string[];
  fees: FeeVerdict;
};

export function budaApiHistory(account: BudaAccount, confirmed?: FeeVerdict["readings"]): BudaApiHistory {
  const stated: Stated[] = [];
  const pending: string[] = [];
  const retained: string[] = [];
  let rejected = 0;
  const moving = new Set(account.changed);
  const moves: BalanceMove[] = [];
  const held: BudaApiHistory["held"] = account.odd.map((o) => ({ what: o.what, day: o.at === null ? null : dayOf(o.at), why: o.why }));
  /** What `read` returns, or null with the item held. */
  const readable = <T>(what: string, day: string, read: () => T): T | null => {
    try {
      return read();
    } catch (err) {
      if (!(err instanceof BudaUnreadableError)) throw err;
      held.push({ what, day, why: err.message.replace(`${what}: `, "") });
      return null;
    }
  };
  const settle = (what: string, at: string, read: () => Stated) => {
    const s = readable(what, dayOf(at), read);
    if (s === null) return;
    stated.push(s);
    moves.push(...s.moves);
  };

  // The market order that filled a quick one is the broker's; one in this account's list is the same trade.
  const done = account.quickOrders.filter((q) => q.state === "confirmed");
  const quickOf = new Map(done.flatMap((q) => (q.trade_order_id == null ? [] : [[q.trade_order_id, q] as const])));
  for (const q of account.quickOrders) {
    if (q.state === "confirmed") settle(`Buda quick order ${q.id}`, q.created_at, () => quickOrderStated(q));
    else if (q.state === "rejected") rejected += 1;
    else if (q.state !== "quoted") {
      pending.push(`quick order ${q.id} (${q.state})`);
      moving.add(q.base_currency).add(q.quote_currency);
    }
  }
  for (const o of account.orders) {
    const executed = !isZero(o.traded_amount.amount);
    const quick = quickOf.get(o.id);
    const what = `Buda order ${o.id}`;
    if (quick) {
      if (o.market.base_currency !== quick.base_currency || (o.type === "Bid") !== (quick.order_type === "bid")) held.push({ what, day: dayOf(o.created_at), why: `quick order ${quick.id} names it, and it is another trade` });
      continue;
    }
    const ended = o.state === "traded" || o.state === "canceled_and_traded";
    if (ended !== executed && (ended || o.state === "canceled" || o.state === "unprepared")) {
      held.push({ what, day: dayOf(o.created_at), why: `${o.state} with ${executed ? "coins" : "no coins"} traded` });
      moves.push(...(readable(what, dayOf(o.created_at), () => orderStated(o))?.moves ?? []));
    } else if (ended) settle(what, o.created_at, () => orderStated(o));
    else if (o.state === "canceled" || o.state === "unprepared") rejected += 1;
    else {
      pending.push(`order ${o.id} (${o.state})`);
      if (executed) moves.push(...(readable(what, dayOf(o.created_at), () => orderStated(o))?.moves ?? []));
    }
  }
  for (const t of account.transfers) {
    const what = `${t.side} of ${t.currency} ${t.id}`;
    if (t.state === "confirmed") settle(`Buda ${what}`, t.created_at, () => transferStated(t));
    else if (t.state === "rejected") rejected += 1;
    else {
      (t.state === "retained" ? retained : pending).push(`${what} (${t.state})`);
      if (t.side === "withdrawal" && t.state === "pending_confirmation") moving.add(t.currency);
    }
  }

  const fees = readFees(moves, account.balances, moving, confirmed);
  const events: ExchangeEvent[] = [];
  for (const s of stated) {
    if (s.question && fees.readings[s.question] === undefined) {
      if (fees.waiting.includes(s.question)) pending.push(`${s.what} (its fee waits for the balance to stand still)`);
      else held.push({ what: s.what, day: s.day, why: "no balance proves whether its fee is inside the amount or on top of it" });
      continue;
    }
    const event = readable(s.what, s.day, () => {
      const parsed = exchangeEventSchema.safeParse(s.event(fees.readings));
      if (!parsed.success) throw new BudaUnreadableError(`${s.what}: ${parsed.error.issues[0]?.message ?? "refused"}`);
      return parsed.data;
    });
    if (event) events.push(event);
  }
  const still = [...new Set([...account.balances.keys(), ...fees.checks.map((c) => c.currency)])].filter((c) => !moving.has(c));
  return { payload: events.length === 0 ? null : budaPayload(events), pending, rejected, retained, held, unserved: account.unserved, still, fees };
}
