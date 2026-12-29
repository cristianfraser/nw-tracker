/**
 * Which events of an exchange's history are on file already. A pure rule over the rows the accounts hold, whoever wrote
 * them: an earlier send of the same history, the other route that states it (the site's files, the API), or a person.
 *
 * An event is `on_file`, `new`, or `unclear`: a row on file may be it, or another's, and nothing tells which. An
 * unclear one is never written nor taken as read (either could count one move twice, or drop one): a person settles it.
 *
 * Rows are taken one to one, each by one event, so two equal events of a day are two rows:
 * - pesos: the row of the same day, side and amount;
 * - coins sent: a row of exactly the units; else a larger one, the network fee inside, when only one way of sharing the
 *   day's rows out leaves the send with one; else a fee with no send beside it, which says the coins never stopped being
 *   the person's. That last one is believed only once a return proves it: the coins that came back less every coin sent
 *   that way are exactly the units of the return on file;
 * - coins received: a row of exactly the units, or the return above;
 * - a trade: the row with its id; else one of the same day, side, coin, units and pesos, since the two routes give one
 *   trade different ids; else the only one of its very second that is nearly it.
 *
 * A send's network fee, where the history states one, goes to the send whose fee row says exactly it first. One no row
 * says is `feeHeld` when it may be on file in another form: the send is a person's row, which may hold it or have it
 * recorded elsewhere, or a fee of the coin, whatever its day, or coins sent near it, are explained by no event.
 *
 * The history lists everything that moved, so a row that no event took is somebody's word for a move stated otherwise
 * (another day, a rounded amount, two orders as one): an event with no row of its own near one of its side is unclear,
 * not new, however far apart their amounts are. So is a trade of exactly a row's units and pesos on any day: an order
 * that waited for its price has the day it was placed on one route and the day it was filled on another.
 */
import { dayWithinWindow, type ExchangeAccountHistoryPayload, type ExchangeCoin, type ExchangeEvent, type ExchangeTrade } from "nw-tracker-contracts";
import type { CryptoMovementKind } from "./cryptoMovementKinds.js";
import { MATCH_WINDOWS } from "./matching/windows.js";

/** Pesos that entered or left the wallet, trades aside; `kind` is null on a row nobody gave one. */
export type WalletRow = { id: number; day: string; side: "in" | "out"; amount: number; kind: "abono" | "retiro" | null };
export type CoinRow = { id: number; coin: ExchangeCoin; day: string; units: number; kind: Extract<CryptoMovementKind, "coin_out" | "send_fee" | "coin_in" | "round_trip_return">; /** Written by an import of the exchange's history, not by a person. */ byImport: boolean };
/** The coin's row of a trade: in a swap, of the coin bought. `tradeId` and `at` (Chile wall clock) are null on a row without the exchange's record. */
export type TradeRow = { id: number; coin: ExchangeCoin; day: string; side: "buy" | "sell" | "swap"; units: number; pesos: number; tradeId: string | null; at: string | null };

type Untitled = Exclude<ExchangeEvent, { type: "trade" }>;
type CoinSend = Extract<ExchangeEvent, { type: "coin_send" }>;
type CoinReceive = Extract<ExchangeEvent, { type: "coin_receive" }>;

export type Recognition =
  | { as: "new" }
  /** `answered`: the row says what the history does not (a send's network fee, where coins came from). */
  | { as: "on_file"; movementId: number; answered: boolean; /** The network fee the rows of a send say, in its coin; null: none. */ fee: number | null; /** The fee stated for a send may be on file in a form no rule reads. */ feeHeld?: true }
  | { as: "unclear" };

/** Half of the ninth decimal: the exchange counts coins to that. */
const UNITS_EPS = 5e-10;
export const sameUnits = (a: number, b: number): boolean => Math.abs(a - b) < UNITS_EPS;
const near = (anchor: string, day: string) => dayWithinWindow(anchor, day, MATCH_WINDOWS.exchange_event_row);

const statedFee = (e: CoinSend): number => Number(e.network_fee ?? 0);

function groupBy<K, T>(items: readonly T[], keyOf: (item: T) => K): Map<K, T[]> {
  const out = new Map<K, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    const group = out.get(key);
    if (group) group.push(item);
    else out.set(key, [item]);
  }
  return out;
}

export function recogniseEvents(events: ExchangeAccountHistoryPayload["events"], onFile: { wallet: readonly WalletRow[]; coins: readonly CoinRow[]; trades: readonly TradeRow[] }): Map<ExchangeEvent, Recognition> {
  const out = new Map<ExchangeEvent, Recognition>();
  recogniseTrades(events.filter((e) => e.type === "trade"), onFile.trades, out);
  const untitled = events.filter((e): e is Untitled => e.type !== "trade");
  recogniseCash(untitled.filter((e) => e.type === "cash_deposit" || e.type === "cash_withdrawal"), onFile.wallet, out);
  for (const [coin, ofCoin] of groupBy(untitled.filter((e) => e.type === "coin_send" || e.type === "coin_receive"), (e) => e.coin)) {
    recogniseCoins(ofCoin, onFile.coins.filter((r) => r.coin === coin), out);
  }
  return out;
}

function recogniseCash(events: readonly Extract<Untitled, { amount: number }>[], rows: readonly WalletRow[], out: Map<ExchangeEvent, Recognition>): void {
  const sideOf = (e: (typeof events)[number]) => (e.type === "cash_deposit" ? "in" : "out");
  // Of equal rows, the one that already says what it is.
  const free = [...rows].sort((a, b) => Number(a.kind == null) - Number(b.kind == null) || a.id - b.id);
  for (const e of events) {
    const at = free.findIndex((r) => r.day === e.day && r.side === sideOf(e) && r.amount === e.amount);
    const [row] = at < 0 ? [] : free.splice(at, 1);
    if (row) out.set(e, { as: "on_file", movementId: row.id, answered: true, fee: null });
  }
  for (const e of events) {
    if (!out.has(e)) out.set(e, { as: free.some((r) => r.side === sideOf(e) && near(e.day, r.day)) ? "unclear" : "new" });
  }
}

function recogniseCoins(events: readonly (CoinSend | CoinReceive)[], rows: readonly CoinRow[], out: Map<ExchangeEvent, Recognition>): void {
  const free = new Set(rows);
  const freeOf = (kind: CoinRow["kind"], day?: string) => [...free].filter((r) => r.kind === kind && (day === undefined || r.day === day));
  const take = (e: ExchangeEvent, row: CoinRow, answered: boolean, fee: number | null = null) => {
    free.delete(row);
    out.set(e, { as: "on_file", movementId: row.id, answered, fee });
  };
  const takeExact = (e: CoinSend | CoinReceive, kind: CoinRow["kind"], answered: boolean) => {
    const row = freeOf(kind, e.day).find((r) => sameUnits(r.units, Number(e.units)));
    if (row) take(e, row, answered);
  };
  const sends = events.filter((e) => e.type === "coin_send");
  const receipts = events.filter((e) => e.type === "coin_receive");

  for (const e of sends) takeExact(e, "coin_out", false);
  // A row that holds the very fee the history states.
  for (const e of sends) {
    if (out.has(e) || statedFee(e) === 0) continue;
    const row = freeOf("coin_out", e.day).find((r) => sameUnits(r.units, Number(e.units) + statedFee(e)));
    if (row) take(e, row, true, statedFee(e));
  }
  for (const e of receipts) takeExact(e, "coin_in", false);
  for (const e of receipts) if (!out.has(e)) takeExact(e, "round_trip_return", true);

  /** Sends whose only row is a fee: on file if a return proves the coins came back. */
  let returned: { send: CoinSend; fee: CoinRow }[] = [];
  for (const [day, ofDay] of groupBy(sends, (e) => e.day)) {
    const askFee = () => ofDay.filter((e) => { const r = out.get(e); return r?.as === "on_file" && !r.answered; });
    const withRow = askFee();
    const larger = shareOutLargerRows(ofDay.filter((e) => !out.has(e)), freeOf("coin_out", day));
    for (const [e, row] of larger.taken) take(e, row, true, row.units - Number(e.units));
    for (const e of larger.unclear) out.set(e, { as: "unclear" });
    for (const row of larger.spoken) free.delete(row);
    const without = ofDay.filter((e) => !out.has(e));
    // A fee goes first to a send with a row of its own.
    const fees = freeOf("send_fee", day);
    const give = (e: CoinSend, fee: CoinRow) => {
      fees.splice(fees.indexOf(fee), 1);
      free.delete(fee);
      const own = out.get(e);
      if (own?.as === "on_file") out.set(e, { ...own, answered: true, fee: fee.units });
    };
    for (const e of withRow) {
      const fee = e.network_fee == null ? undefined : fees.find((f) => sameUnits(f.units, statedFee(e)));
      if (fee) give(e, fee);
    }
    const asking = askFee().filter((e) => withRow.includes(e));
    if (fees.length > 0 && fees.length < asking.length && asking.some((e) => e.network_fee != null)) {
      // Which of the sends these fees are of is not known, and each has one stated.
      for (const e of asking) out.set(e, { as: "unclear" });
      for (const fee of fees.splice(0)) free.delete(fee);
    }
    for (const e of asking) {
      const [fee] = fees;
      if (fee && out.get(e)?.as === "on_file") give(e, fee);
    }
    if (fees.length === 0) continue;
    if (fees.length < without.length) for (const e of without) out.set(e, { as: "unclear" });
    else returned.push(...without.flatMap((send, i) => (fees[i] ? [{ send, fee: fees[i] }] : [])));
  }
  for (const e of [...receipts].filter((r) => !out.has(r)).sort((a, b) => a.day.localeCompare(b.day))) {
    const before = returned.filter((r) => r.send.day <= e.day);
    const kept = Number(e.units) - before.reduce((sum, r) => sum + Number(r.send.units), 0);
    const row = before.length === 0 ? undefined : freeOf("round_trip_return", e.day).find((r) => sameUnits(r.units, kept));
    if (!row) continue;
    take(e, row, true);
    for (const r of before) take(r.send, r.fee, true, r.fee.units);
    returned = returned.filter((r) => !before.includes(r));
  }
  for (const { send } of returned) out.set(send, { as: "unclear" });

  const rest = [...free];
  for (const e of sends) {
    const own = out.get(e);
    if (own?.as !== "on_file" || own.answered || statedFee(e) === 0) continue;
    const written = rows.find((r) => r.id === own.movementId)?.byImport === true;
    if (!written || rest.some((r) => r.kind === "send_fee" || (r.kind === "coin_out" && near(e.day, r.day)))) out.set(e, { ...own, feeHeld: true });
  }
  const isOut = (r: CoinRow) => r.kind === "coin_out" || r.kind === "send_fee";
  for (const e of events) {
    if (!out.has(e)) out.set(e, { as: rest.some((r) => near(e.day, r.day) && isOut(r) === (e.type === "coin_send")) ? "unclear" : "new" });
  }
}

/** What the two routes round a trade's pesos to: its price, amount and commission are each printed in whole pesos. */
export const TRADE_PESOS_ROUNDING = 2;
/** Two trades of one second this near in units or in pesos are one, stated differently. */
const ALIKE_SHARE = 0.02;
/** The routes may take the time of one trade at different moments of it (quoted, ordered). */
const SAME_TRADE_MINUTES = 10;

/** What of a trade a coin row states: `pesos` is null in a swap, whose pesos are the app's own. */
export function tradeFacts(t: ExchangeTrade): { side: TradeRow["side"]; units: number; pesos: number | null } {
  const bought = t.received.asset === t.coin;
  const cash = bought ? t.paid : t.received;
  const pesos = cash.asset === "clp" ? Number(cash.amount) : null; // convention-ok: the wallet of the one exchange read is in pesos
  return { side: pesos == null ? "swap" : bought ? "buy" : "sell", units: Number(bought ? t.received.amount : t.paid.amount), pesos };
}

function recogniseTrades(trades: readonly ExchangeTrade[], rows: readonly TradeRow[], out: Map<ExchangeEvent, Recognition>): void {
  const free = new Set(rows);
  const take = (t: ExchangeTrade, row: TradeRow) => {
    free.delete(row);
    out.set(t, { as: "on_file", movementId: row.id, answered: true, fee: null });
  };
  const byId = new Map(rows.flatMap((r) => (r.tradeId == null ? [] : [[r.tradeId, r] as const])));
  for (const t of trades) {
    const row = byId.get(t.trade_id);
    if (row) take(t, row);
  }
  const open = () => trades.filter((t) => !out.has(t));
  const minuteOf = (at: string) => Date.parse(`${at.replace(" ", "T")}Z`) / 60_000;
  const sameKind = (t: ExchangeTrade, r: TradeRow) => r.coin === t.coin && r.side === tradeFacts(t).side;
  const same = (t: ExchangeTrade, r: TradeRow) => {
    const f = tradeFacts(t);
    return sameKind(t, r) && r.day === t.at.slice(0, 10) && sameUnits(r.units, f.units) && (f.pesos == null || Math.abs(r.pesos - f.pesos) <= TRADE_PESOS_ROUNDING);
  };
  const timesAgree = (t: ExchangeTrade, r: TradeRow) => r.at == null || Math.abs(minuteOf(r.at) - minuteOf(t.at)) <= SAME_TRADE_MINUTES;
  const share = (a: number, b: number) => Math.abs(a - b) <= ALIKE_SHARE * Math.max(a, b);
  const alike = (t: ExchangeTrade, r: TradeRow) => {
    const f = tradeFacts(t);
    return sameKind(t, r) && (share(r.units, f.units) || (f.pesos != null && share(r.pesos, f.pesos)));
  };
  /**
   * Takes the rows that can be no other event's: as many events as rows, each fitting them all. One event with several
   * rows, or several with one, are left.
   */
  const pairOnly = (fits: (t: ExchangeTrade, r: TradeRow) => boolean) => {
    const pairs = open().map((t) => ({ t, own: [...free].filter((r) => fits(t, r)) }));
    for (const { t, own } of pairs) {
      const rivals = pairs.filter((p) => p.own.some((r) => own.includes(r)));
      const row = own[rivals.findIndex((p) => p.t === t)];
      if (row && rivals.length === own.length && rivals.every((p) => p.own.length === own.length && p.own.every((r) => own.includes(r)))) take(t, row);
    }
  };
  const sameSecond = (t: ExchangeTrade, r: TradeRow) => r.at === t.at;
  // The most certain first: what is taken leaves the rest fewer rows to be confused with.
  pairOnly((t, r) => same(t, r) && sameSecond(t, r));
  pairOnly((t, r) => same(t, r) && timesAgree(t, r));
  pairOnly((t, r) => alike(t, r) && sameSecond(t, r));
  const mayBe = (t: ExchangeTrade, r: TradeRow) => {
    const f = tradeFacts(t);
    return sameKind(t, r) && (near(t.at.slice(0, 10), r.day) || (f.pesos != null && sameUnits(r.units, f.units) && Math.abs(r.pesos - f.pesos) <= TRADE_PESOS_ROUNDING));
  };
  for (const t of open()) out.set(t, { as: [...free].some((r) => mayBe(t, r)) ? "unclear" : "new" });
}

/**
 * The rows larger than a send, shared out among the sends of their day. A send that has a row in every fullest way of
 * sharing them is on file, one that has none in any is left; the others are unclear, and the rows that fit one are
 * `spoken` for.
 */
function shareOutLargerRows(sends: readonly CoinSend[], rows: readonly CoinRow[]): { taken: Map<CoinSend, CoinRow>; unclear: CoinSend[]; spoken: CoinRow[] } {
  const fits = (e: CoinSend, r: CoinRow) => r.units > Number(e.units);
  /** The smallest sends first, each with the smallest row left that holds it: no other way gives more sends a row. */
  const share = (of: readonly CoinSend[], among: readonly CoinRow[]): Map<CoinSend, CoinRow> => {
    const left = [...among].sort((a, b) => a.units - b.units || a.id - b.id);
    const shared = new Map<CoinSend, CoinRow>();
    for (const e of [...of].sort((a, b) => Number(a.units) - Number(b.units))) {
      const at = left.findIndex((r) => fits(e, r));
      const [row] = at < 0 ? [] : left.splice(at, 1);
      if (row) shared.set(e, row);
    }
    return shared;
  };
  const taken = share(sends, rows);
  if (taken.size === sends.length) return { taken, unclear: [], spoken: [] };
  const without = <T>(items: readonly T[], item: T) => items.filter((x) => x !== item);
  const mayHaveNone = (e: CoinSend) => share(without(sends, e), rows).size === taken.size;
  const mayHaveOne = (e: CoinSend) => rows.some((r) => fits(e, r) && share(without(sends, e), without(rows, r)).size === taken.size - 1);
  const unclear = sends.filter((e) => mayHaveNone(e) && mayHaveOne(e));
  for (const e of sends) if (mayHaveNone(e)) taken.delete(e);
  return { taken, unclear, spoken: rows.filter((r) => unclear.some((e) => fits(e, r))) };
}
