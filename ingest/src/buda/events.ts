/** What the two routes of Buda's history share, its files (`history.ts`) and its API (`apiHistory.ts`): how a trade's legs follow from its facts, and the order of the events. */
import { compareDecimals, EXCHANGE_COINS, subtractDecimals, type ExchangeAccountHistoryPayload, type ExchangeCoin, type ExchangeEvent, type ExchangeTrade } from "nw-tracker-contracts";

/** An event the app cannot state: it alone is held and named by the API's route, never read some other way. */
export class BudaUnreadableError extends Error {
  override name = "BudaUnreadableError";
  /** `facts`: the event as far as it is known, to look for it on file. */
  constructor(message: string, readonly facts: ExchangeEvent | null = null) {
    super(message);
  }
}

export type BudaTrade = {
  id: string;
  side: "buy" | "sell" | "swap";
  /** The coin bought or sold; in a swap, the one bought. */
  coin: ExchangeCoin;
  /** The coins of the order, before a commission charged in them. */
  units: string;
  price: string;
  priceCurrency: "clp" | "btc";
  fee: string;
  feeCurrency: "clp" | ExchangeCoin;
  /** Chile wall clock. */
  at: string;
  /** What left or entered in the currency it is priced in, a commission charged in it included. */
  quoteMoved: string;
};

export const isCoin = (text: string): text is ExchangeCoin => (EXCHANGE_COINS as readonly string[]).includes(text);

export function coinOf(text: string, where: string): ExchangeCoin {
  const coin = text.toLowerCase();
  if (!isCoin(coin)) throw new BudaUnreadableError(`${where}: the app does not know the coin «${text}»`);
  return coin;
}

/** A commission in the coin comes out of the coins bought; a sale hands over the units of its order. */
export function exchangeTrade(t: BudaTrade, where: string): ExchangeTrade {
  const feeInCoin = t.feeCurrency === t.coin;
  if (!feeInCoin && t.feeCurrency !== "clp") throw new BudaUnreadableError(`${where}: a commission in ${t.feeCurrency}`); // convention-ok: Buda charges in the coin or in pesos
  if (feeInCoin && compareDecimals(t.fee, t.units) >= 0) throw new BudaUnreadableError(`${where}: a commission as large as what it is of`);
  const base = { type: "trade", at: t.at, trade_id: t.id, coin: t.coin, units: t.units, price: t.price, price_currency: t.priceCurrency, fee: t.fee, fee_currency: t.feeCurrency } as const;
  const quote = { asset: t.priceCurrency, amount: t.quoteMoved };
  if (t.side === "sell") return { ...base, paid: { asset: t.coin, amount: t.units }, received: quote };
  return { ...base, paid: quote, received: { asset: t.coin, amount: feeInCoin ? subtractDecimals(t.units, t.fee) : t.units } };
}

/** Money and coins in first, then the trades by their time, then what left: the order in which a day can have happened. */
const RANK: Record<ExchangeEvent["type"], number> = { cash_deposit: 0, coin_receive: 0, trade: 1, coin_send: 2, cash_withdrawal: 2 };
const dayOf = (e: ExchangeEvent) => (e.type === "trade" ? e.at.slice(0, 10) : e.day);
const timeOf = (e: ExchangeEvent) => (e.type === "trade" ? e.at : "");

export function budaPayload(events: readonly ExchangeEvent[]): ExchangeAccountHistoryPayload {
  return {
    exchange: "buda",
    events: [...events].sort((a, b) => dayOf(a).localeCompare(dayOf(b)) || RANK[a.type] - RANK[b.type] || timeOf(a).localeCompare(timeOf(b))),
  };
}
