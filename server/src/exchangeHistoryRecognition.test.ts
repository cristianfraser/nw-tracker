import type { ExchangeEvent, ExchangeTrade } from "nw-tracker-contracts";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { recogniseEvents, type CoinRow, type TradeRow, type WalletRow } from "./exchangeHistoryRecognition.js";

const D = (n: number) => `2012-03-${String(n).padStart(2, "0")}`;
const send = (day: number, units: number, fee: number | null = null): ExchangeEvent => ({ type: "coin_send", day: D(day), coin: "eth", units: String(units), network_fee: fee == null ? null : String(fee) });
const receive = (day: number, units: number): ExchangeEvent => ({ type: "coin_receive", day: D(day), coin: "eth", units: String(units) });
const deposit = (day: number, amount: number): ExchangeEvent => ({ type: "cash_deposit", day: D(day), amount, currency: "clp" });
let nextId = 1;
/** A row the import wrote, unless `byImport` says it is a person's. */
const row = (kind: CoinRow["kind"], day: number, units: number, byImport = true): CoinRow => ({ id: nextId++, coin: "eth", day: D(day), units, kind, byImport });
const cash = (day: number, amount: number, more: Partial<WalletRow> = {}): WalletRow => ({ id: nextId++, day: D(day), side: "in", amount, kind: "abono", ...more });

/** Each event's answer in a word: `new`, `unclear`, `open` (on file, the history's question still unanswered), `held` (its fee may be on file in another form) or `answered`. */
const judge = (events: ExchangeEvent[], coins: CoinRow[], wallet: WalletRow[] = [], trades: TradeRow[] = []) => {
  const found = recogniseEvents(events, { wallet, coins, trades });
  return events.map((e) => {
    const r = found.get(e);
    return r?.as === "on_file" ? (r.answered ? "answered" : r.feeHeld ? "held" : "open") : r?.as;
  });
};

describe("which events of an exchange's history are on file", () => {
  it("takes rows of exactly the units one to one: a twin with no row is new", () => {
    expect(judge([send(9, 0.2), send(9, 0.2)], [row("coin_out", 9, 0.2)])).toEqual(["open", "new"]);
    expect(judge([receive(9, 0.2), receive(9, 0.2)], [row("coin_in", 9, 0.2)])).toEqual(["open", "new"]);
  });

  it("shares the larger rows of a day out when every send has one", () => {
    expect(judge([send(9, 0.3), send(9, 0.1)], [row("coin_out", 9, 0.101), row("coin_out", 9, 0.301)])).toEqual(["answered", "answered"]);
  });

  it("asks when one row may be either of two sends, or both, and writes the send it cannot hold", () => {
    expect(judge([send(9, 0.3), send(9, 0.1)], [row("coin_out", 9, 0.401)])).toEqual(["unclear", "unclear"]);
    expect(judge([send(9, 0.3), send(9, 0.1)], [row("coin_out", 9, 0.101)])).toEqual(["new", "answered"]);
  });

  it("gives a fee to the send that has a row, and leaves a later send of the day new", () => {
    expect(judge([send(9, 0.3), send(9, 0.1)], [row("coin_out", 9, 0.3), row("send_fee", 9, 0.001)])).toEqual(["answered", "new"]);
  });

  it("reads fees alone as coins that came back only when the return is what the sends leave of it", () => {
    const history = [send(3, 0.3), send(5, 0.1), receive(9, 1)];
    const fees = [row("send_fee", 3, 0.001), row("send_fee", 5, 0.001)];
    expect(judge(history, [...fees, row("round_trip_return", 9, 0.6)])).toEqual(["answered", "answered", "answered"]);
    expect(judge(history, [...fees, row("round_trip_return", 9, 0.5)])).toEqual(["unclear", "unclear", "unclear"]);
    expect(judge(history.slice(0, 2), fees)).toEqual(["unclear", "unclear"]);
    expect(judge([receive(9, 1)], [row("round_trip_return", 9, 1)])).toEqual(["answered"]);
  });

  it("asks about a move with no row of its day and one near that nothing took", () => {
    expect(judge([send(9, 0.2)], [row("coin_out", 8, 0.2)])).toEqual(["unclear"]);
    expect(judge([send(9, 0.2), send(8, 0.2)], [row("coin_out", 8, 0.2)])).toEqual(["new", "open"]);
    expect(judge([send(9, 0.2)], [row("coin_out", 20, 0.2)])).toEqual(["new"]);
  });

  it("asks about a move beside a row no event explains, however its amount was typed", () => {
    // Rounded by hand, below and above.
    expect(judge([send(9, 0.123456)], [row("coin_out", 9, 0.1234)])).toEqual(["unclear"]);
    expect(judge([receive(9, 0.123456)], [row("coin_in", 9, 0.1235)])).toEqual(["unclear"]);
    expect(judge([receive(9, 0.123456)], [row("round_trip_return", 11, 0.2)])).toEqual(["unclear"]);
    expect(judge([send(9, 0.2)], [row("send_fee", 10, 0.001)])).toEqual(["unclear"]);
    expect(judge([deposit(9, 100_000)], [], [cash(9, 99_500)])).toEqual(["unclear"]);
    expect(judge([deposit(9, 100_000)], [], [cash(12, 101_000)])).toEqual(["unclear"]);
    // What another event explains is no candidate, nor is one of the other side or far away.
    expect(judge([deposit(9, 100_000), deposit(10, 500)], [], [cash(10, 500)])).toEqual(["new", "answered"]);
    expect(judge([deposit(9, 100_000)], [], [cash(9, 99_500, { side: "out", kind: "retiro" })])).toEqual(["new"]);
    expect(judge([deposit(9, 100_000)], [], [cash(20, 100_000)])).toEqual(["new"]);
  });

  it("takes pesos by day, side and amount, one to one", () => {
    expect(judge([deposit(9, 100), deposit(9, 100)], [], [cash(9, 100)])).toEqual(["answered", "new"]);
    expect(judge([deposit(9, 100)], [], [cash(9, 100, { side: "out", kind: "retiro" })])).toEqual(["new"]);
    expect(judge([deposit(9, 100)], [], [cash(10, 100, { kind: null })])).toEqual(["unclear"]);
  });

  it("knows every event of a history it wrote, in any order, and takes only what is added as new", () => {
    const event = fc.oneof(
      fc.record({ day: fc.integer({ min: 1, max: 6 }), units: fc.integer({ min: 1, max: 4 }) }).map((x) => send(x.day, x.units)),
      fc.record({ day: fc.integer({ min: 1, max: 6 }), units: fc.integer({ min: 1, max: 4 }) }).map((x) => receive(x.day, x.units)),
      fc.record({ day: fc.integer({ min: 1, max: 6 }), units: fc.integer({ min: 1, max: 4 }) }).map((x) => deposit(x.day, x.units))
    );
    const written = (events: readonly ExchangeEvent[]) => ({
      coins: events.flatMap((e) => (e.type === "coin_send" || e.type === "coin_receive" ? [row(e.type === "coin_send" ? "coin_out" : "coin_in", Number(e.day.slice(8)), Number(e.units))] : [])),
      wallet: events.flatMap((e) => (e.type === "cash_deposit" ? [cash(Number(e.day.slice(8)), e.amount)] : [])),
    });
    fc.assert(
      fc.property(fc.array(event, { maxLength: 12 }), fc.array(event, { maxLength: 4 }), fc.nat(), (first, added, seed) => {
        const events = [...first, ...added];
        const turned = events.map((_, i) => events[(i + seed) % events.length]).filter((e): e is ExchangeEvent => e !== undefined);
        const found = [...recogniseEvents(turned, { ...written(first), trades: [] }).values()].map((r) => r.as);
        expect(found.filter((as) => as === "new")).toHaveLength(added.length);
        expect(found.filter((as) => as === "on_file")).toHaveLength(first.length);
      })
    );
  });
});

describe("a send whose network fee is stated", () => {
  it("takes the row that holds the very fee, and the fee row that says it", () => {
    expect(judge([send(9, 0.1, 0.002)], [row("coin_out", 9, 0.102)])).toEqual(["answered"]);
    // The fee row is the second send's: the first one's is still to be written.
    expect(judge([send(9, 0.3, 0.001), send(9, 0.1, 0.002)], [row("coin_out", 9, 0.3), row("coin_out", 9, 0.1), row("send_fee", 9, 0.002)])).toEqual(["open", "answered"]);
  });

  it("asks when a fee may be of either send, or was entered another day", () => {
    expect(judge([send(9, 0.3, 0.001), send(9, 0.1, 0.002)], [row("coin_out", 9, 0.3), row("coin_out", 9, 0.1), row("send_fee", 9, 0.003)])).toEqual(["unclear", "unclear"]);
    expect(judge([send(9, 0.1, 0.002)], [row("coin_out", 9, 0.1), row("send_fee", 10, 0.002)])).toEqual(["held"]);
    expect(judge([send(9, 0.1)], [row("coin_out", 9, 0.1), row("send_fee", 10, 0.002)])).toEqual(["open"]);
  });

  it("asks about a row short of the units", () => {
    expect(judge([send(9, 0.1, 0.002)], [row("coin_out", 9, 0.098)])).toEqual(["unclear"]);
    expect(judge([send(9, 0.1, 0.002)], [row("coin_out", 9, 0.05)])).toEqual(["unclear"]);
  });

  it("adds a fee only beside a send the import wrote, while no fee of the coin is unexplained", () => {
    const sent = send(9, 0.1, 0.002);
    expect(judge([sent], [row("coin_out", 9, 0.1)])).toEqual(["open"]);
    // A person's: the fee may be in it, or be recorded some other way.
    expect(judge([sent], [row("coin_out", 9, 0.1, false)])).toEqual(["held"]);
    // One fee for many sends, entered much later; a fee entered as coins sent.
    expect(judge([sent], [row("coin_out", 9, 0.1), row("send_fee", 28, 0.01)])).toEqual(["held"]);
    expect(judge([sent], [row("coin_out", 9, 0.1), row("coin_out", 10, 0.002)])).toEqual(["held"]);
    // A fee another send explains is no candidate.
    expect(judge([sent, send(28, 0.3, 0.01)], [row("coin_out", 9, 0.1), row("coin_out", 28, 0.3), row("send_fee", 28, 0.01)])).toEqual(["open", "answered"]);
    // Nothing is missing where the history states no fee, or none was charged.
    expect(judge([send(9, 0.1), send(10, 0.1, 0)], [row("coin_out", 9, 0.1, false), row("coin_out", 10, 0.1, false)])).toEqual(["open", "open"]);
  });
});

describe("a trade that another route states by another id", () => {
  const trade = (id: string, day: number, more: { units?: string; pesos?: string; time?: string } = {}): ExchangeTrade => ({
    type: "trade", at: `${D(day)} ${more.time ?? "10:20:30"}`, trade_id: id, coin: "eth", units: more.units ?? "0.5", price: "600000", price_currency: "clp", fee: "0", fee_currency: "clp",
    paid: { asset: "clp", amount: more.pesos ?? "300000" }, received: { asset: "eth", amount: more.units ?? "0.5" },
  });
  const onFile = (t: ExchangeTrade, more: Partial<TradeRow> = {}): TradeRow => ({ id: nextId++, coin: "eth", day: t.at.slice(0, 10), side: "buy", units: Number(t.units), pesos: Number(t.paid.amount), tradeId: `panel-${t.trade_id}`, at: t.at, ...more });
  const judgeTrades = (events: ExchangeTrade[], rows: TradeRow[]) => judge(events, [], [], rows).map((a) => (a === "answered" ? "on_file" : a));

  it("is the row of its day, side, units and pesos, whatever wrote it", () => {
    const t = trade("order-1", 9);
    expect(judgeTrades([t], [onFile(t)])).toEqual(["on_file"]);
    expect(judgeTrades([t], [onFile(t, { tradeId: null, at: null })])).toEqual(["on_file"]);
    expect(judgeTrades([t], [onFile(t, { pesos: 300_001, at: `${D(9)} 10:20:33` })])).toEqual(["on_file"]);
    expect(judgeTrades([t], [onFile(t, { side: "sell" })])).toEqual(["new"]);
    expect(judgeTrades([t], [])).toEqual(["new"]);
  });

  it("tells twins of one day apart by their time, and asks when nothing does", () => {
    const [a, b] = [trade("order-1", 9), trade("order-2", 9, { time: "18:00:00" })];
    expect(judgeTrades([a, b], [onFile(b)])).toEqual(["new", "on_file"]);
    expect(judgeTrades([a, b], [onFile(a), onFile(b)])).toEqual(["on_file", "on_file"]);
    expect(judgeTrades([a, b], [onFile(a, { tradeId: null, at: null })])).toEqual(["unclear", "unclear"]);
    const sameSecond = trade("order-3", 9);
    expect(judgeTrades([a, sameSecond], [onFile(a), onFile(a)])).toEqual(["on_file", "on_file"]);
    expect(judgeTrades([a, sameSecond], [onFile(a)])).toEqual(["unclear", "unclear"]);
  });

  it("asks about one stated nearly the same, unless it is of the very second", () => {
    const t = trade("order-1", 9);
    expect(judgeTrades([t], [onFile(t, { units: 0.498, at: `${D(9)} 10:20:33` })])).toEqual(["unclear"]);
    expect(judgeTrades([t], [onFile(t, { units: 0.498 })])).toEqual(["on_file"]);
    expect(judgeTrades([t], [onFile(t, { day: D(10), at: null })])).toEqual(["unclear"]);
    expect(judgeTrades([t], [onFile(t, { at: `${D(9)} 20:00:00` })])).toEqual(["unclear"]);
  });

  it("asks about one beside a trade nothing explains, and about the same trade of any day", () => {
    const t = trade("order-1", 9);
    // Two orders on file as one row, or typed roughly.
    expect(judgeTrades([t], [onFile(t, { units: 1.2, pesos: 720_000 })])).toEqual(["unclear"]);
    // An order that waited for its price: one route dates it when placed, the other when filled.
    expect(judgeTrades([t], [onFile(t, { day: D(28), at: `${D(28)} 09:00:00` })])).toEqual(["unclear"]);
    expect(judgeTrades([t], [onFile(t, { day: D(28), at: `${D(28)} 09:00:00`, units: 1.2, pesos: 720_000 })])).toEqual(["new"]);
    // UTC beside Chile's clock, past midnight.
    expect(judgeTrades([trade("order-2", 9, { time: "22:30:00" })], [onFile(t, { day: D(10), at: `${D(10)} 02:30:00` })])).toEqual(["unclear"]);
  });

  it("knows every trade another route wrote, in any order, and takes only what is added as new", () => {
    const spec = fc.record({ day: fc.integer({ min: 1, max: 20 }), units: fc.integer({ min: 1, max: 8 }), second: fc.integer({ min: 0, max: 59 }) });
    fc.assert(
      fc.property(fc.uniqueArray(spec, { selector: (x) => `${x.day} ${x.second}`, maxLength: 12 }), fc.nat(), (specs, seed) => {
        // Each unit count has its own size, so that two trades are never nearly the same.
        const trades = specs.map((x, i) => trade(`order-${i}`, x.day, { units: String(2 ** x.units), pesos: String(1000 * 2 ** x.units), time: `10:00:${String(x.second).padStart(2, "0")}` }));
        const rows = trades.map((t) => onFile(t));
        const turned = trades.map((_, i) => trades[(i + seed) % trades.length]).filter((t): t is ExchangeTrade => t !== undefined);
        expect(judgeTrades(turned, rows).every((a) => a === "on_file")).toBe(true);
        expect(judgeTrades([...turned, trade("order-new", 25)], rows).at(-1)).toBe("new");
      })
    );
  });
});
