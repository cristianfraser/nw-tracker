/**
 * Buda's history as its API states it, read into the same `exchange.account_history` payload as the site's files
 * (`history.ts`): orders, quick orders («precio reservado»), deposits and withdrawals of every market and currency.
 *
 * - Only what is settled is an event: a pending one enters on the run after it settles, and one refused never does. A state
 *   the documentation does not name fails.
 * - A trade is named `order-<id>` or `quick-<id>`: the two count apart, and neither may be the id the site's panel shows. The
 *   server knows a trade on file by its facts (`exchangeHistoryRecognition.ts`).
 * - An order's `total_exchanged` is without its commission: the documentation's sale of 3.625.000 pesos has one of 19.937,5,
 *   0,55 % of it. An example proves little, so one with a commission is an event only while the balance of the
 *   commission's currency closes (`feeReadings.ts`).
 * - What the app cannot state (another coin, a sale for bitcoin, a commission where none is expected) fails, never left out.
 */
import { addDecimals, compareDecimals, decimalTextSchema, divideDecimals, subtractDecimals, type ExchangeAccountHistoryPayload, type ExchangeEvent } from "nw-tracker-contracts";
import { z } from "zod";
import { BudaShapeError, type BudaReader } from "./apiClient.js";
import { budaPayload, coinOf, exchangeTrade, isCoin, type BudaTrade } from "./events.js";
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

export type BudaAccount = { orders: Order[]; quickOrders: QuickOrder[]; transfers: Transfer[]; balances: Map<string, string>; /** Currencies whose balance changed while the account was read. */ changed: Set<string> };

async function readBalances(reader: BudaReader): Promise<Map<string, string>> {
  const { balances } = await reader.one("balances", z.object({ balances: z.array(balanceSchema) }));
  return new Map(balances.map((b) => [b.id, b.amount.amount]));
}

export async function readBudaAccount(reader: BudaReader): Promise<BudaAccount> {
  const before = await readBalances(reader);
  const { markets } = await reader.one("markets", z.object({ markets: z.array(marketSchema).min(1) }));
  const orders: Order[] = [];
  for (const market of markets) orders.push(...(await reader.all(`markets/${market.id.toLowerCase()}/orders`, "orders", orderSchema)).map((o) => ({ ...o, market })));
  const quickOrders = await reader.all("reserved_price_orders", "reserved_price_orders", quickOrderSchema);
  const transfers: Transfer[] = [];
  for (const currency of before.keys()) {
    for (const side of ["deposit", "withdrawal"] as const) {
      transfers.push(...(await reader.all(`currencies/${currency}/${side}s`, `${side}s`, transferSchema)).map((t) => ({ ...t, currency, side })));
    }
  }
  const balances = await readBalances(reader);
  return { orders, quickOrders, transfers, balances, changed: new Set([...balances].filter(([c, amount]) => before.get(c) !== amount).map(([c]) => c)) };
}

const CHILE_CLOCK = new Intl.DateTimeFormat("sv-SE", { timeZone: "America/Santiago", dateStyle: "short", timeStyle: "medium" });
/** An instant as the wall clock of Chile, which the site shows: «2031-03-09 13:02:03». */
const chileSecond = (instant: string): string => CHILE_CLOCK.format(new Date(instant));

const isZero = (amount: string): boolean => compareDecimals(amount, "0") === 0;
const PESOS = "clp"; // convention-ok: the wallet of the exchange is in pesos

/** An event with what it did to the balances. `fee`: what must hold before it is stated, none without one: its open question answered, or its currency's balance closed. */
type Stated = { what: string; moves: BalanceMove[]; fee: { currency: string; question: FeeQuestion | null } | null; event: (readings: FeeVerdict["readings"]) => ExchangeEvent };

function readingOf(readings: FeeVerdict["readings"], question: FeeQuestion, fee: string) {
  const reading = readings[question];
  // Without a fee both readings are one.
  if (reading === undefined && !isZero(fee)) throw new Error(`the fee of a ${question} is read before its question is answered`);
  return reading ?? "on_top";
}

/** `traded` is what `tradedUnits` coins were worth, commissions aside: their price. */
function tradeEvent(t: Omit<BudaTrade, "price" | "priceCurrency"> & { quote: string; traded: string; tradedUnits: string }, where: string): ExchangeEvent {
  if (t.quote !== PESOS && t.quote !== "btc") throw new Error(`${where}: priced in ${t.quote}, which the app does not read`);
  if (t.side === "sell" && t.quote !== PESOS) throw new Error(`${where}: a sale priced in ${t.quote} is not read yet`);
  const inPesos = t.quote === PESOS;
  const { quote, traded, tradedUnits, ...trade } = t;
  return exchangeTrade({ ...trade, priceCurrency: quote, price: divideDecimals(traded, tradedUnits, inPesos ? 0 : 8), quoteMoved: inPesos ? divideDecimals(t.quoteMoved, "1", 0) : t.quoteMoved }, where);
}

const sideOf = (bid: boolean, quote: string): BudaTrade["side"] => (bid ? (quote === PESOS ? "buy" : "swap") : "sell");

function feeCurrencyOf(currency: string, where: string): BudaTrade["feeCurrency"] {
  return currency === PESOS ? "clp" : coinOf(currency, where); // convention-ok: Buda charges in the coin or in pesos
}

function expectCurrency(money: { currency: string }, currency: string, where: string): void {
  if (money.currency !== currency) throw new BudaShapeError(where, `an amount in ${money.currency}, not in ${currency}`);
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
  const moves: BalanceMove[] = [{ side: "out", ...gives }, { side: "in", ...gets }];
  if (!isZero(fee)) {
    if (o.paid_fee.currency !== base && o.paid_fee.currency !== quote) throw new BudaShapeError(where, `a commission in ${o.paid_fee.currency}`);
    moves.push({ side: "out", currency: o.paid_fee.currency, amount: fee });
  }
  return {
    what: where,
    moves,
    fee: isZero(fee) ? null : { currency: o.paid_fee.currency, question: null },
    event: () => {
      const feeInQuote = o.paid_fee.currency === quote;
      if (!bid && !feeInQuote && !isZero(fee)) throw new Error(`${where}: a sale with its commission in ${o.paid_fee.currency} is not read yet`);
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
  if (q.quotation_incomplete) throw new Error(`${where}: done and quoted for a part of its amount, so what it moved is not known`);
  const question = bid ? "quick_buy" : "quick_sell";
  const [gives, gets] = bid ? [q.quote_amount, q.base_amount] : [q.base_amount, q.quote_amount];
  const fee = q.fee.amount;
  return {
    what: where,
    moves: [{ side: "out", ...gives, ...(isZero(fee) ? {} : { fee: { question, amount: fee } }) }, { side: "in", ...gets }],
    fee: isZero(fee) ? null : { currency: q.fee.currency, question },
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
  if (!isZero(fee) && !sendsCoins) throw new Error(`${where}: it has a fee, and the app has no place for one there`);
  const day = chileSecond(t.created_at).slice(0, 10);
  return {
    what: where,
    moves: [{ side: t.side === "deposit" ? "in" : "out", currency: t.currency, amount, ...(isZero(fee) ? {} : { fee: { question: "withdrawal", amount: fee } }) }],
    fee: isZero(fee) ? null : { currency: t.currency, question: "withdrawal" },
    event: (readings) => {
      if (t.currency === PESOS) {
        const pesos = Number(amount);
        if (!Number.isSafeInteger(pesos)) throw new Error(`${where}: not a whole number of pesos`);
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
  /** Settled, and not stated: no balance proves how their fee reads. */
  unread: string[];
  fees: FeeVerdict;
};

export function budaApiHistory(account: BudaAccount, confirmed?: FeeVerdict["readings"]): BudaApiHistory {
  const stated: Stated[] = [];
  const pending: string[] = [];
  const retained: string[] = [];
  let rejected = 0;
  const moving = new Set(account.changed);
  const moves: BalanceMove[] = [];
  const settle = (s: Stated) => {
    stated.push(s);
    moves.push(...s.moves);
  };

  // The market order that filled a quick one is the broker's; one in this account's list is the same trade.
  const done = account.quickOrders.filter((q) => q.state === "confirmed");
  const quickOf = new Map(done.flatMap((q) => (q.trade_order_id == null ? [] : [[q.trade_order_id, q] as const])));
  for (const q of account.quickOrders) {
    if (q.state === "confirmed") settle(quickOrderStated(q));
    else if (q.state === "rejected") rejected += 1;
    else if (q.state !== "quoted") {
      pending.push(`quick order ${q.id} (${q.state})`);
      moving.add(q.base_currency).add(q.quote_currency);
    }
  }
  for (const o of account.orders) {
    const executed = !isZero(o.traded_amount.amount);
    const quick = quickOf.get(o.id);
    if (quick) {
      if (o.market.base_currency !== quick.base_currency || (o.type === "Bid") !== (quick.order_type === "bid")) throw new Error(`Buda quick order ${quick.id} names order ${o.id}, which is another trade`);
      continue;
    }
    const ended = o.state === "traded" || o.state === "canceled_and_traded";
    if (ended !== executed && (ended || o.state === "canceled" || o.state === "unprepared")) throw new BudaShapeError(`order ${o.id}`, `${o.state} with ${executed ? "coins" : "no coins"} traded`);
    if (ended) settle(orderStated(o));
    else if (o.state === "canceled" || o.state === "unprepared") rejected += 1;
    else {
      pending.push(`order ${o.id} (${o.state})`);
      if (executed) moves.push(...orderStated(o).moves);
    }
  }
  for (const t of account.transfers) {
    const what = `${t.side} of ${t.currency} ${t.id}`;
    if (t.state === "confirmed") settle(transferStated(t));
    else if (t.state === "rejected") rejected += 1;
    else {
      (t.state === "retained" ? retained : pending).push(`${what} (${t.state})`);
      if (t.side === "withdrawal" && t.state === "pending_confirmation") moving.add(t.currency);
    }
  }

  const fees = readFees(moves, account.balances, moving, confirmed);
  const unread: string[] = [];
  const events: ExchangeEvent[] = [];
  for (const s of stated) {
    const check = fees.checks.find((c) => c.currency === s.fee?.currency);
    const question = s.fee?.question;
    const proven = s.fee === null || (question ? fees.readings[question] !== undefined : check !== undefined && !check.moving && check.closes.length > 0);
    if (proven) events.push(s.event(fees.readings));
    else if (question ? fees.waiting.includes(question) : check?.moving) pending.push(`${s.what} (its fee waits for the balance to stand still)`);
    else unread.push(s.what);
  }
  return { payload: events.length === 0 ? null : budaPayload(events), pending, rejected, retained, unread, fees };
}
