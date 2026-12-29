/**
 * Fintual's whole dollar-wallet list, read from the site's own `/gql/` (the lists the wallet's
 * movements page asks for, operation `WalletMovements`, captured 2026-10-30), when the wallet's
 * stated balance differs from the app's ledger: the server pairs each movement with the ledger and
 * books what the mails missed (`broker.movements` with `wallet_balance`). Its executed trades are also
 * sent by themselves (`broker.listed_trades`), as they say which ticker a trade mail's company name is.
 *
 * Every amount is decoded positive in dollars; `occurred_on` is Fintual's own day where it states
 * one (a dividend's and interest's `date`), else the Chile day of the execution instant (a dollar
 * purchase's forex execution, a trade's fill, a withdrawal's execution). Unfilled orders (cancelled,
 * pending) and peso deposits not yet converted move no dollars and are left out. A list the
 * decoder does not know (mergers, partial calls, compensations, returns of capital, ACAT and
 * warrant cash) holding anything throws: the list must add up to the balance, and an unread list
 * would leave it short.
 */
import type { BrokerMovement } from "nw-tracker-contracts";
import type { FintualGql } from "./gqlRequest.js";
import { chileWallClock } from "../santander/fetchHistory.js";
import { decodeFintualCashInterests } from "./walletInterest.js";

const OPERATION = "NwTrackerWalletMovements";
const LISTS = `
  stocksWalletCashInterests(limit: $limit, offset: $offset) { id date createdAt amount }
  stocksWalletDividends(limit: $limit, offset: $offset) { id date createdAt netCapital { amount currency } asset { symbol } }
  stocksDomesticBankDeposits(limit: $limit, offset: $offset) { id capital { amount currency } forexOrder { id executedAt foreignCapital { amount currency } } }
  stocksWalletWithdrawals(limit: $limit, offset: $offset) { transactionUuid tag amount { amount currency } executedAt }
  stocksWalletAssetSubscriptionInstructions(limit: $limit, offset: $offset) { id assetOrder { id capital { amount currency } asset { symbol } fulfilledAt shares state } }
  stocksWalletAssetRedemptionInstructions(limit: $limit, offset: $offset) { id assetOrder { id capital { amount currency } asset { symbol } fulfilledAt shares state } }
  stocksWalletCashMergers(limit: $limit, offset: $offset) { id }
  stocksWalletPartialCalls(limit: $limit, offset: $offset) { id }
  stocksWalletCompensations(limit: $limit, offset: $offset) { id }`;
const QUERY = `query ${OPERATION}($limit: Int!, $offset: Int!) {${LISTS}
  stocksPendingDomesticBankWithdrawals { id }
  stocksPendingDivestments { divestmentOperationUuid }
  stocksUsdPaymentsPendingPayments { id }
  stocksWalletReturnOfCapitals { returnOfCapitals { id } }
  stocksWalletAcatCashActivities { cashInbounds { __typename } cashOutbounds { __typename } fees { __typename } }
  stocksWalletWarrantExerciseCashActivities { fees { __typename } costs { __typename } }
}`;
const PAGE = 100;
const MAX_PAGES = 20;

const PAGED = [
  "stocksWalletCashInterests",
  "stocksWalletDividends",
  "stocksDomesticBankDeposits",
  "stocksWalletWithdrawals",
  "stocksWalletAssetSubscriptionInstructions",
  "stocksWalletAssetRedemptionInstructions",
  "stocksWalletCashMergers",
  "stocksWalletPartialCalls",
  "stocksWalletCompensations",
] as const;
const UNREAD_PAGED = ["stocksWalletCashMergers", "stocksWalletPartialCalls", "stocksWalletCompensations"] as const;

type Obj = Record<string, unknown>;

function list(data: Obj, field: string): Obj[] {
  const rows = data[field];
  if (!Array.isArray(rows)) throw new Error(`Fintual /gql: ${field} missing or not a list`);
  return rows as Obj[];
}

function dollars(money: unknown, what: string): number {
  const { amount, currency } = (money ?? {}) as Obj;
  if (currency !== "USD" || typeof amount !== "number" || !(amount > 0)) { // convention-ok: Fintual's stock wallet holds dollars only
    throw new Error(`Fintual ${what}: ${JSON.stringify(money)} is not a positive dollar amount`);
  }
  return Math.round(amount * 100) / 100;
}

function chileDay(instant: unknown, what: string): { on: string; at: string } {
  if (typeof instant !== "string" || Number.isNaN(Date.parse(instant))) throw new Error(`Fintual ${what}: instant ${JSON.stringify(instant)}`);
  return { on: chileWallClock(new Date(instant)).slice(0, 10), at: new Date(instant).toISOString() };
}

/** Shares as the contract's decimal string (Fintual prints up to 9 decimals). */
function sharesText(shares: unknown, what: string): string {
  if (typeof shares !== "number" || !(shares > 0)) throw new Error(`Fintual ${what}: shares ${JSON.stringify(shares)}`);
  return shares.toFixed(9).replace(/0+$/, "").replace(/\.$/, "");
}

function symbolOf(asset: unknown, what: string): string {
  const symbol = (asset as Obj | null)?.symbol;
  if (typeof symbol !== "string" || !/^[A-Z][A-Z0-9.]{0,9}$/.test(symbol)) throw new Error(`Fintual ${what}: symbol ${JSON.stringify(symbol)}`);
  return symbol;
}

const movement = (m: Omit<BrokerMovement, "currency" | "price" | "commission" | "dividend" | "incomplete" | "order_id"> & Partial<BrokerMovement>): BrokerMovement => ({
  currency: "usd",
  price: null,
  commission: null,
  order_id: null,
  dividend: null,
  incomplete: null,
  ...m,
});

/** The executed trades of the merged pages: they need nothing of the other lists, so what is pending or unread there hides none. */
export function decodeFintualTrades(data: Obj): BrokerMovement[] {
  const out: BrokerMovement[] = [];
  for (const [field, kind] of [["stocksWalletAssetSubscriptionInstructions", "buy"], ["stocksWalletAssetRedemptionInstructions", "sell"]] as const) {
    for (const t of list(data, field)) {
      const order = t.assetOrder as Obj | null;
      const what = `${kind} ${String(t.id)}`;
      if (order == null || order.fulfilledAt == null) continue; // cancelled or still pending: no dollars moved
      if (order.state !== "fulfilled") throw new Error(`Fintual ${what}: filled but in state ${JSON.stringify(order.state)}`);
      const ticker = symbolOf(order.asset, what);
      const day = chileDay(order.fulfilledAt, what);
      out.push(movement({
        movement_id: `fintual-${kind}:${String(t.id)}`, kind, ticker, occurred_on: day.on, occurred_at: day.at,
        amount: dollars(order.capital, what), units: sharesText(order.shares, what), order_id: String(order.id).slice(0, 64),
        title: `${kind === "buy" ? "Compra" : "Venta"} ${ticker}`,
      }));
    }
  }
  return out;
}

/** Decode the merged pages of every list into the wallet's dollar movements. */
export function decodeFintualWalletMovements(data: Obj): BrokerMovement[] {
  for (const field of UNREAD_PAGED) {
    if (list(data, field).length > 0) throw new Error(`Fintual wallet: ${field} is not empty — the app does not read it yet`);
  }
  const roc = (data.stocksWalletReturnOfCapitals as Obj | null)?.returnOfCapitals;
  if (!Array.isArray(roc)) throw new Error("Fintual /gql: stocksWalletReturnOfCapitals missing");
  if (roc.length > 0) throw new Error("Fintual wallet: returns of capital are not read yet");
  for (const [field, keys] of [
    ["stocksWalletAcatCashActivities", ["cashInbounds", "cashOutbounds", "fees"]],
    ["stocksWalletWarrantExerciseCashActivities", ["fees", "costs"]],
  ] as const) {
    const group = data[field] as Obj | null;
    if (group == null) throw new Error(`Fintual /gql: ${field} missing`);
    for (const k of keys) {
      if (list(group, k).length > 0) throw new Error(`Fintual wallet: ${field}.${k} is not empty — the app does not read it yet`);
    }
  }

  const out: BrokerMovement[] = decodeFintualCashInterests({ stocksWalletCashInterests: list(data, "stocksWalletCashInterests") });

  for (const d of list(data, "stocksWalletDividends")) {
    const what = `dividend ${String(d.id)}`;
    if (typeof d.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(d.date)) throw new Error(`Fintual ${what}: date ${JSON.stringify(d.date)}`);
    const ticker = symbolOf(d.asset, what);
    out.push(movement({
      movement_id: `fintual-dividend:${String(d.id)}`, kind: "dividend", ticker, occurred_on: d.date,
      occurred_at: chileDay(d.createdAt, what).at, amount: dollars(d.netCapital, what), units: null, title: `Dividendo ${ticker}`,
    }));
  }

  for (const d of list(data, "stocksDomesticBankDeposits")) {
    const what = `dollar purchase ${String(d.id)}`;
    const fx = d.forexOrder as Obj | null;
    if (fx == null || fx.executedAt == null) continue; // pesos not converted yet: no dollars moved
    const { amount: clp, currency } = (d.capital ?? {}) as Obj;
    // A dollar purchase is paid in pesos from the Fintual peso balance.
    if (currency !== "CLP" || typeof clp !== "number" || !(clp > 0)) throw new Error(`Fintual ${what}: capital ${JSON.stringify(d.capital)}`); // convention-ok: Fintual's peso side
    const day = chileDay(fx.executedAt, what);
    out.push(movement({
      movement_id: `fintual-deposit:${String(d.id)}`, kind: "deposit", ticker: null, occurred_on: day.on, occurred_at: day.at,
      amount: dollars(fx.foreignCapital, what), units: null, title: "Compraste dólares", counter: { amount: clp, currency: "clp" },
    }));
  }

  for (const w of list(data, "stocksWalletWithdrawals")) {
    const what = `withdrawal ${String(w.transactionUuid)}`;
    if (w.tag !== "usd_bank_withdrawal") throw new Error(`Fintual ${what}: tag ${JSON.stringify(w.tag)} is not read yet`);
    const day = chileDay(w.executedAt, what);
    out.push(movement({
      movement_id: `fintual-withdrawal:${String(w.transactionUuid)}`, kind: "withdrawal", ticker: null, occurred_on: day.on, occurred_at: day.at,
      amount: dollars(w.amount, what), units: null, title: "Retiro en dólares",
    }));
  }

  out.push(...decodeFintualTrades(data));
  return out;
}

const PENDING = [
  ["stocksPendingDomesticBankWithdrawals", "a withdrawal"],
  ["stocksPendingDivestments", "a sale"],
  ["stocksUsdPaymentsPendingPayments", "a payment"],
] as const;
const ORDERS = [["stocksWalletAssetSubscriptionInstructions", "a buy"], ["stocksWalletAssetRedemptionInstructions", "a sale"]] as const;

/**
 * What Fintual lists as pending that the balance may already count, null when nothing: a withdrawal, a divestment, a
 * payment, or an order neither filled nor cancelled. Read again later.
 */
export function fintualWalletPending(data: Obj): string | null {
  const open = (t: Obj) => {
    const order = t.assetOrder as Obj | null;
    return order != null && order.fulfilledAt == null && order.state !== "canceled";
  };
  const what = [...PENDING.filter(([f]) => list(data, f).length > 0), ...ORDERS.filter(([f]) => list(data, f).some(open))].map(([, name]) => name);
  return what.length === 0 ? null : [...new Set(what)].join(" and ");
}

/** Every page of every list, merged into one answer. */
export async function fetchFintualWalletLists(gql: FintualGql): Promise<Obj> {
  let merged: Obj | null = null;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const data = (await gql(OPERATION, QUERY, { limit: PAGE, offset: page * PAGE }, {
      referer: "https://fintual.cl/f/stocks/wallet/movements/",
    })) as Obj;
    if (merged == null) merged = data;
    else for (const f of PAGED) (merged[f] as Obj[]).push(...list(data, f));
    if (PAGED.every((f) => list(data, f).length < PAGE)) return merged;
  }
  throw new Error(`Fintual wallet lists: more than ${MAX_PAGES * PAGE} rows — paging is not advancing`);
}
