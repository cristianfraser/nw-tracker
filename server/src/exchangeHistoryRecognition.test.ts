import type { ExchangeEvent } from "nw-tracker-contracts";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { recogniseEvents, type CoinRow, type WalletRow } from "./exchangeHistoryRecognition.js";

const D = (n: number) => `2012-03-${String(n).padStart(2, "0")}`;
const send = (day: number, units: number): ExchangeEvent => ({ type: "coin_send", day: D(day), coin: "eth", units: String(units), network_fee: null });
const receive = (day: number, units: number): ExchangeEvent => ({ type: "coin_receive", day: D(day), coin: "eth", units: String(units) });
const deposit = (day: number, amount: number): ExchangeEvent => ({ type: "cash_deposit", day: D(day), amount, currency: "clp" });
let nextId = 1;
const row = (kind: CoinRow["kind"], day: number, units: number): CoinRow => ({ id: nextId++, coin: "eth", day: D(day), units, kind });
const cash = (day: number, amount: number, more: Partial<WalletRow> = {}): WalletRow => ({ id: nextId++, day: D(day), side: "in", amount, kind: "abono", ...more });

/** Each event's answer in a word: `new`, `unclear`, `open` (on file, the history's question still unanswered) or `answered`. */
const judge = (events: ExchangeEvent[], coins: CoinRow[], wallet: WalletRow[] = []) => {
  const found = recogniseEvents(events, { wallet, coins });
  return events.map((e) => {
    const r = found.get(e);
    return r?.as === "on_file" ? (r.answered ? "answered" : "open") : r?.as;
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
        const found = [...recogniseEvents(turned, written(first)).values()].map((r) => r.as);
        expect(found.filter((as) => as === "new")).toHaveLength(added.length);
        expect(found.filter((as) => as === "on_file")).toHaveLength(first.length);
      })
    );
  });
});
