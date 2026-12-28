/**
 * Which events of an exchange's history are on file already, of those the exchange gives no id: pesos in and out, coins
 * sent and received. A pure rule over the rows the accounts hold, whoever wrote them: an earlier send of the same
 * history, or a person.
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
 * - coins received: a row of exactly the units, or the return above.
 *
 * The history lists everything that moved, so a row that no event of its day took is somebody's word for a move of
 * another day: an event with no row of its own near one is unclear, not new.
 */
import { dayWithinWindow, type ExchangeAccountHistoryPayload, type ExchangeCoin, type ExchangeEvent } from "nw-tracker-contracts";
import type { CryptoMovementKind } from "./cryptoMovementKinds.js";
import { MATCH_WINDOWS } from "./matching/windows.js";

/** Pesos that entered or left the wallet, trades aside; `kind` is null on a row nobody gave one. */
export type WalletRow = { id: number; day: string; side: "in" | "out"; amount: number; kind: "abono" | "retiro" | null };
export type CoinRow = { id: number; coin: ExchangeCoin; day: string; units: number; kind: Extract<CryptoMovementKind, "coin_out" | "send_fee" | "coin_in" | "round_trip_return"> };

type Untitled = Exclude<ExchangeEvent, { type: "trade" }>;
type CoinSend = Extract<ExchangeEvent, { type: "coin_send" }>;
type CoinReceive = Extract<ExchangeEvent, { type: "coin_receive" }>;

export type Recognition =
  | { as: "new" }
  /** `answered`: the row says what the history does not (a send's network fee, where coins came from). */
  | { as: "on_file"; movementId: number; answered: boolean }
  | { as: "unclear" };

/** Half of the ninth decimal: the exchange counts coins to that. */
const UNITS_EPS = 5e-10;
export const sameUnits = (a: number, b: number): boolean => Math.abs(a - b) < UNITS_EPS;
const near = (anchor: string, day: string) => dayWithinWindow(anchor, day, MATCH_WINDOWS.exchange_event_row);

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

export function recogniseEvents(events: ExchangeAccountHistoryPayload["events"], onFile: { wallet: readonly WalletRow[]; coins: readonly CoinRow[] }): Map<ExchangeEvent, Recognition> {
  const out = new Map<ExchangeEvent, Recognition>();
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
    if (row) out.set(e, { as: "on_file", movementId: row.id, answered: true });
  }
  for (const e of events) {
    if (!out.has(e)) out.set(e, { as: free.some((r) => r.side === sideOf(e) && r.amount === e.amount && near(e.day, r.day)) ? "unclear" : "new" });
  }
}

function recogniseCoins(events: readonly (CoinSend | CoinReceive)[], rows: readonly CoinRow[], out: Map<ExchangeEvent, Recognition>): void {
  const free = new Set(rows);
  const freeOf = (kind: CoinRow["kind"], day?: string) => [...free].filter((r) => r.kind === kind && (day === undefined || r.day === day));
  const take = (e: ExchangeEvent, row: CoinRow, answered: boolean) => {
    free.delete(row);
    out.set(e, { as: "on_file", movementId: row.id, answered });
  };
  const takeExact = (e: CoinSend | CoinReceive, kind: CoinRow["kind"], answered: boolean) => {
    const row = freeOf(kind, e.day).find((r) => sameUnits(r.units, Number(e.units)));
    if (row) take(e, row, answered);
  };
  const sends = events.filter((e) => e.type === "coin_send");
  const receipts = events.filter((e) => e.type === "coin_receive");

  for (const e of sends) takeExact(e, "coin_out", false);
  for (const e of receipts) takeExact(e, "coin_in", false);
  for (const e of receipts) if (!out.has(e)) takeExact(e, "round_trip_return", true);

  /** Sends whose only row is a fee: on file if a return proves the coins came back. */
  let returned: { send: CoinSend; fee: CoinRow }[] = [];
  for (const [day, ofDay] of groupBy(sends, (e) => e.day)) {
    const withRow = ofDay.filter((e) => out.has(e));
    const larger = shareOutLargerRows(ofDay.filter((e) => !out.has(e)), freeOf("coin_out", day));
    for (const [e, row] of larger.taken) take(e, row, true);
    for (const e of larger.unclear) out.set(e, { as: "unclear" });
    for (const row of larger.spoken) free.delete(row);
    const without = ofDay.filter((e) => !out.has(e));
    // A fee goes first to a send with a row of its own.
    const fees = freeOf("send_fee", day);
    for (const e of withRow) {
      const fee = fees.shift();
      if (!fee) break;
      free.delete(fee);
      const own = out.get(e);
      if (own?.as === "on_file") out.set(e, { ...own, answered: true });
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
    for (const r of before) take(r.send, r.fee, true);
    returned = returned.filter((r) => !before.includes(r));
  }
  for (const { send } of returned) out.set(send, { as: "unclear" });

  const rest = [...free];
  for (const e of events) {
    if (out.has(e)) continue;
    const units = Number(e.units);
    const mayBe = (r: CoinRow) =>
      near(e.day, r.day) && (e.type === "coin_send" ? r.kind === "coin_out" && r.units > units - UNITS_EPS : (r.kind === "coin_in" || r.kind === "round_trip_return") && r.units < units + UNITS_EPS);
    out.set(e, { as: rest.some(mayBe) ? "unclear" : "new" });
  }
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
