/**
 * Buda's history as its site exports it, read into an `exchange.account_history` payload: every executed event with
 * the exact units that moved.
 *
 * Two documents state it, both under `cfraser/buda/`:
 * - `buda-history.csv`, the list of «Historial»: every event, but a trade without its commission;
 * - `buda-trade-details-<day>.json`, the «Detalles de la transacción» panel of each trade: its id, units, price and
 *   commission. Several files add up; one trade in two of them must read the same.
 *
 * Both are needed: a trade without its panel has no commission, and none is estimated, so it fails, as does a panel
 * whose trade the list does not have. The two are held to each other: the pesos the list prints must be what the
 * panel's units, price and commission make, to the rounding of a price printed in whole pesos.
 */
import {
  chileSecondSchema,
  compareDecimals,
  EXCHANGE_COINS,
  isoDateSchema,
  multiplyDecimals,
  parseChileanInteger,
  subtractDecimals,
  type ExchangeAccountHistoryPayload,
  type ExchangeCoin,
  type ExchangeEvent,
  type ExchangeTrade,
} from "nw-tracker-contracts";
import { parseJsonWith } from "nw-tracker-contracts/formats/json";
import { z } from "zod";
import { parseCommaCsv } from "../formats/commaCsv.js";

const HISTORY_COLUMNS = ["date", "kind", "status", "coin", "coin_amount", "clp"] as const;
const DETAIL_COLUMNS = ["type", "amount", "clp", "fee", "price", "created_at", "id"] as const;

const REJECTED = "Rechazado";
/** Each kind of row, the status it has once executed, and whether it names a coin and its pesos. */
const KINDS = {
  buy: { done: ["Ejecutada", "Confirmada"], coin: true, pesos: true },
  sell: { done: ["Ejecutada", "Confirmada"], coin: true, pesos: true },
  coin_swap: { done: ["Ejecutada", "Confirmada"], coin: true, pesos: false },
  coin_out: { done: ["Transferido"], coin: true, pesos: false },
  coin_in: { done: ["Abonado"], coin: true, pesos: false },
  abono_clp: { done: ["Abonado"], coin: false, pesos: true },
  retiro_clp: { done: ["Transferido"], coin: false, pesos: true },
} as const satisfies Record<string, { done: readonly string[]; coin: boolean; pesos: boolean }>;
type RowKind = keyof typeof KINDS;

type HistoryRow = { line: number; day: string; kind: RowKind; coin: ExchangeCoin | null; units: string | null; pesos: number | null };
type Detail = {
  id: string;
  side: "buy" | "sell" | "swap";
  coin: ExchangeCoin;
  units: string;
  pesos: number | null;
  price: string;
  priceCurrency: "clp" | "btc";
  fee: string;
  feeCurrency: "clp" | ExchangeCoin;
  at: string;
};

const isCoin = (text: string): text is ExchangeCoin => (EXCHANGE_COINS as readonly string[]).includes(text);

function coinOf(text: string, where: string): ExchangeCoin {
  const coin = text.toLowerCase();
  if (!isCoin(coin)) throw new Error(`${where}: the app does not know the coin «${text}»`);
  return coin;
}

/** The executed rows of the list, and how many it says were rejected. */
export function readHistoryCsv(text: string): { rows: HistoryRow[]; rejected: number } {
  const { columns, rows: records } = parseCommaCsv(text);
  if (columns.join() !== HISTORY_COLUMNS.join()) throw new Error(`Buda history: columns «${columns.join()}», not «${HISTORY_COLUMNS.join()}»`);
  const rows: HistoryRow[] = [];
  let rejected = 0;
  for (const [i, r] of records.entries()) {
    const line = i + 2;
    const where = `Buda history, line ${line}`;
    const cell = (name: (typeof HISTORY_COLUMNS)[number]): string => {
      const v = r[name];
      if (v === undefined) throw new Error(`${where}: no «${name}»`);
      return v.trim();
    };
    const kindText = cell("kind");
    if (!Object.hasOwn(KINDS, kindText)) throw new Error(`${where}: unknown kind «${kindText}»`);
    const kind = kindText as RowKind;
    const shape = KINDS[kind];
    const status = cell("status");
    if (status === REJECTED) {
      rejected += 1;
      continue;
    }
    if (!(shape.done as readonly string[]).includes(status)) throw new Error(`${where}: a ${kind} with the unknown status «${status}»`);
    const day = isoDateSchema.safeParse(cell("date"));
    if (!day.success) throw new Error(`${where}: «${cell("date")}» is no day`);
    if ((cell("coin") !== "") !== shape.coin || (cell("coin_amount") !== "") !== shape.coin) throw new Error(`${where}: a ${kind} ${shape.coin ? "without" : "with"} its coin`);
    if ((cell("clp") !== "") !== shape.pesos) throw new Error(`${where}: a ${kind} ${shape.pesos ? "without" : "with"} its pesos`);
    const pesos = shape.pesos ? Number(cell("clp")) : null;
    if (pesos !== null && (!Number.isInteger(pesos) || pesos <= 0)) throw new Error(`${where}: «${cell("clp")}» is no amount of pesos`);
    const units = shape.coin ? cell("coin_amount") : null;
    if (units !== null && compareDecimals(units, "0") <= 0) throw new Error(`${where}: ${kind} of no coins`);
    rows.push({ line, day: day.data, kind, coin: shape.coin ? coinOf(cell("coin"), where) : null, units, pesos });
  }
  return { rows, rejected };
}

const detailsFileSchema = z.object({ source: z.string(), columns: z.array(z.string()), rows: z.array(z.string()) }).strict();

/** The panels of several files, each trade once. */
export function readTradeDetails(files: readonly { name: string; text: string }[]): Detail[] {
  const seen = new Map<string, string>();
  const out: Detail[] = [];
  for (const { name, text } of files) {
    const file = parseJsonWith(detailsFileSchema, text, name);
    if (file.columns.join() !== DETAIL_COLUMNS.join()) throw new Error(`${name}: columns «${file.columns.join()}», not «${DETAIL_COLUMNS.join()}»`);
    for (const row of file.rows) {
      const detail = readDetail(row, name);
      const before = seen.get(detail.id);
      if (before === row) continue;
      if (before !== undefined) throw new Error(`${name}: trade ${detail.id} reads «${row}», and «${before}» elsewhere`);
      seen.set(detail.id, row);
      out.push(detail);
    }
  }
  return out;
}

/** «1.234,0056» → «1234.0056», digits as printed. */
function chileanDecimal(text: string, where: string): string {
  if (!/^(?:0|[1-9]\d{0,2}(?:\.\d{3})*|[1-9]\d*)(?:,\d+)?$/.test(text)) throw new Error(`${where}: «${text}» is no number`);
  return text.replace(/\./g, "").replace(",", ".");
}

/** «$1.234» → pesos, «0,5 ETH» → coins. */
function amountOf(text: string, where: string): { currency: "clp" | ExchangeCoin; amount: string } {
  if (text.startsWith("$")) return { currency: "clp", amount: String(parseChileanInteger(text.slice(1))) }; // convention-ok: the site prints pesos as «$»
  const m = /^(\S+) ([A-Z]+)$/.exec(text);
  if (!m?.[1] || !m[2]) throw new Error(`${where}: «${text}» is no amount`);
  return { currency: coinOf(m[2], where), amount: chileanDecimal(m[1], where) };
}

/** «3/9/2031, 1:02:03 PM» → «2031-03-09 13:02:03», Chile time as the site shows it. */
function wallClock(text: string, where: string): string {
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4}), (\d{1,2}):(\d{2}):(\d{2}) (AM|PM)$/.exec(text);
  const [, month, day, year, hour, minute, second, half] = m ?? [];
  if (!month || !day || !year || !hour || !minute || !second || !half || Number(hour) < 1 || Number(hour) > 12) throw new Error(`${where}: «${text}» is no date and time`);
  const h = (Number(hour) % 12) + (half === "PM" ? 12 : 0);
  const at = `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")} ${String(h).padStart(2, "0")}:${minute}:${second}`;
  if (!chileSecondSchema.safeParse(at).success) throw new Error(`${where}: «${text}» is no date and time`);
  return at;
}

function readDetail(row: string, name: string): Detail {
  const cells = row.split("|");
  const [type, amountText, pesosText, feeText, priceText, createdText, id] = cells;
  if (cells.length !== DETAIL_COLUMNS.length || !type || !amountText || pesosText === undefined || !feeText || !priceText || !createdText || !id) {
    throw new Error(`${name}: «${row}» is not a trade's ${DETAIL_COLUMNS.length} fields`);
  }
  const where = `${name}, trade ${id}`;
  // A quick order («Compra ETH») or one of a market's book («Compra mercado ETH/CLP», «Venta limit BTC/CLP»).
  const m = /^(Compra|Venta)(?: (?:mercado|limit) ([A-Z]+)\/([A-Z]+)| ([A-Z]+))$/.exec(type);
  if (!m) throw new Error(`${where}: unknown type «${type}»`);
  const coin = coinOf(m[2] ?? m[4] ?? "", where);
  const quote = (m[3] ?? "CLP").toLowerCase();
  if (quote !== "clp" && quote !== "btc") throw new Error(`${where}: priced in the unknown «${m[3]}»`); // convention-ok: the exchange's two quote currencies
  const side = quote === "btc" ? (m[1] === "Compra" ? "swap" : null) : m[1] === "Compra" ? "buy" : "sell";
  // The list has one swap, a purchase: how a sale for another coin reads in it is not known.
  if (side === null) throw new Error(`${where}: a sale priced in ${m[3]} is not read yet`);
  const amount = amountOf(amountText, where);
  if (amount.currency !== coin) throw new Error(`${where}: «${type}» of ${amountText}`);
  const pesos = pesosText === "" ? null : amountOf(pesosText, where);
  if (pesos != null && pesos.currency !== "clp") throw new Error(`${where}: «${pesosText}» is no amount of pesos`); // convention-ok: the site's pesos column
  const fee = amountOf(feeText, where);
  let price: string;
  if (quote === "clp") { // convention-ok: the site prints a price in pesos with its sign
    const p = amountOf(priceText, where);
    if (p.currency !== "clp") throw new Error(`${where}: a price of «${priceText}»`); // convention-ok: as above
    price = p.amount;
  } else {
    price = chileanDecimal(priceText, where);
  }
  return { id, side, coin, units: amount.amount, pesos: pesos == null ? null : Number(pesos.amount), price, priceCurrency: quote, fee: fee.amount, feeCurrency: fee.currency, at: wallClock(createdText, where) };
}

const SIDE_OF_KIND = { buy: "buy", sell: "sell", coin_swap: "swap" } as const;

/** The trade a row of the list and its panel state together. */
function tradeOf(row: HistoryRow, d: Detail): ExchangeTrade {
  const where = `Buda history, line ${row.line}, trade ${d.id}`;
  const feeInCoin = d.feeCurrency === d.coin;
  if (!feeInCoin && d.feeCurrency !== "clp") throw new Error(`${where}: a commission in ${d.feeCurrency}`); // convention-ok: Buda charges in the coin or in pesos
  const base = { type: "trade", at: d.at, trade_id: d.id, coin: d.coin, units: d.units, price: d.price, price_currency: d.priceCurrency, fee: d.fee, fee_currency: d.feeCurrency } as const;
  const received = feeInCoin ? subtractDecimals(d.units, d.fee) : d.units;
  if (d.side === "swap") {
    // No document prints the coins paid: they are units × price, exact at the coin's eight decimals or not stated at all.
    const paid = multiplyDecimals(d.units, d.price);
    if ((paid.split(".")[1] ?? "").length > 8) throw new Error(`${where}: what it paid is not exact (${paid} ${d.priceCurrency})`);
    if (d.priceCurrency === "clp") throw new Error(`${where}: a swap priced in pesos`); // convention-ok: a swap pays in a coin
    return { ...base, paid: { asset: d.priceCurrency, amount: paid }, received: { asset: d.coin, amount: received } };
  }
  const { pesos } = row;
  if (pesos == null) throw new Error(`${where}: no pesos`);
  if (d.pesos != null && d.pesos !== pesos) throw new Error(`${where}: the list says ${pesos} pesos and its panel ${d.pesos}`);
  // A purchase pays its commission in pesos on top of the coins, a sale out of what they brought.
  const feePesos = feeInCoin ? 0 : Number(d.fee);
  const traded = d.side === "sell" && feeInCoin ? subtractDecimals(d.units, d.fee) : d.units;
  const made = Number(traded) * Number(d.price) + (d.side === "buy" ? feePesos : -feePesos);
  // The price is printed in whole pesos: half of one per coin, and one more each for the amount and the commission.
  if (Math.abs(made - pesos) > 2 + Number(d.units) / 2) throw new Error(`${where}: ${pesos} pesos, but its units, price and commission make ${Math.round(made)}`);
  const cash = { asset: "clp", amount: String(pesos) } as const; // convention-ok: the exchange's wallet is in pesos
  return d.side === "buy" ? { ...base, paid: cash, received: { asset: d.coin, amount: received } } : { ...base, paid: { asset: d.coin, amount: d.units }, received: cash };
}

/** Money and coins in first, then the trades by their time, then what left: the order in which a day can have happened. */
const RANK: Record<ExchangeEvent["type"], number> = { cash_deposit: 0, coin_receive: 0, trade: 1, coin_send: 2, cash_withdrawal: 2 };
const dayOf = (e: ExchangeEvent) => (e.type === "trade" ? e.at.slice(0, 10) : e.day);

export function budaHistoryPayload(rows: readonly HistoryRow[], details: readonly Detail[]): ExchangeAccountHistoryPayload {
  const keyOf = (side: string, coin: string | null, units: string | null, day: string) => [side, coin, units, day].join("|");
  const panels = new Map<string, Detail[]>();
  for (const d of [...details].sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0))) {
    const key = keyOf(d.side, d.coin, d.units, d.at.slice(0, 10));
    panels.set(key, [...(panels.get(key) ?? []), d]);
  }
  const events = rows.map((r): ExchangeEvent => {
    switch (r.kind) {
      case "buy":
      case "sell":
      case "coin_swap": {
        // Of equal orders of one day, the panel of the row's pesos; one of other pesos is reported by `tradeOf`.
        const alike = panels.get(keyOf(SIDE_OF_KIND[r.kind], r.coin, r.units, r.day)) ?? [];
        const same = alike.findIndex((d) => d.pesos === r.pesos);
        const [panel] = alike.splice(same >= 0 ? same : Math.max(0, alike.findIndex((d) => d.pesos == null)), 1);
        if (panel === undefined) throw new Error(`Buda history, line ${r.line}: no trade detail states this ${r.kind} of ${r.units} ${r.coin} on ${r.day}, so its commission is unknown`);
        return tradeOf(r, panel);
      }
      case "abono_clp":
      case "retiro_clp":
        if (r.pesos == null) throw new Error(`Buda history, line ${r.line}: no pesos`);
        return { type: r.kind === "abono_clp" ? "cash_deposit" : "cash_withdrawal", day: r.day, amount: r.pesos, currency: "clp" }; // convention-ok: the exchange's wallet is in pesos
      case "coin_out":
      case "coin_in":
        if (r.coin == null || r.units == null) throw new Error(`Buda history, line ${r.line}: no coin`);
        // The list prints no network fee.
        return r.kind === "coin_out" ? { type: "coin_send", day: r.day, coin: r.coin, units: r.units, network_fee: null } : { type: "coin_receive", day: r.day, coin: r.coin, units: r.units };
    }
  });
  const left = [...panels.values()].flat();
  if (left.length > 0) throw new Error(`${left.length} Buda trade detail(s) are of no trade of the history: ${left.map((d) => d.id).join(", ")}`);
  const time = (e: ExchangeEvent) => (e.type === "trade" ? e.at : "");
  return {
    exchange: "buda",
    events: events.sort((a, b) => dayOf(a).localeCompare(dayOf(b)) || RANK[a.type] - RANK[b.type] || time(a).localeCompare(time(b))),
  };
}
