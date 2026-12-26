import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { db } from "./db.js";
import { recordEquitySplit } from "./equitySplits.js";
import { sumUnitsThroughDate } from "./movementTransfer.js";
import { insertMovement, settleStockSplitRows } from "./movementWrites.js";
import { BROKERAGE_SHARE_UNITS_FLOW_KINDS } from "./shareUnitsFlowKinds.js";

const TICKER = "VTSPLPRP.SN";
const day = (n: number) => `2026-03-${String(n).padStart(2, "0")}`;
/** Two splits further apart than the window that makes two dates one split. */
const SPLIT_DAYS = [8, 20] as const;

type Trade = { kind: "trade"; day: number; units: number };
type Split = { kind: "split"; day: number; numerator: number; denominator: number };

const trade = fc.record({ kind: fc.constant("trade" as const), day: fc.integer({ min: 1, max: 28 }), units: fc.integer({ min: 1, max: 5_000_000 }).map((n) => n / 1e5), buy: fc.boolean() })
  .map((t): Trade => ({ kind: "trade", day: t.day, units: t.buy ? t.units : -t.units }));
const ratio = fc.constantFrom([2, 1], [3, 1], [10, 1], [3, 2], [1, 4], [1, 10]);
const story = fc
  .tuple(fc.array(trade, { minLength: 1, maxLength: 8 }), ratio, ratio)
  .map(([trades, a, b]): (Trade | Split)[] => [
    ...trades,
    { kind: "split", day: SPLIT_DAYS[0], numerator: a[0]!, denominator: a[1]! },
    { kind: "split", day: SPLIT_DAYS[1], numerator: b[0]!, denominator: b[1]! },
  ])
  .chain((events) => fc.tuple(fc.constant(events), fc.shuffledSubarray(events, { minLength: events.length, maxLength: events.length })));

class Rollback extends Error {}

function rowsAfter(events: readonly (Trade | Split)[]): { rows: Map<string, number>; held: number } {
  let out: { rows: Map<string, number>; held: number } | undefined;
  try {
    db.transaction(() => {
      const leaf = db.prepare(`SELECT id FROM asset_groups WHERE slug LIKE 'brokerage_acciones__%' LIMIT 1`).get() as { id: number };
      const account = (ticker: string | null) =>
        Number(db.prepare(`INSERT INTO accounts (asset_group_id, name, equity_ticker) VALUES (?, ?, ?)`).run(leaf.id, `vitest split property ${ticker}`, ticker).lastInsertRowid);
      const stock = account(TICKER);
      const cash = account(null);
      for (const e of events) {
        if (e.kind === "split") recordEquitySplit({ ticker: TICKER, ex_date: day(e.day), numerator: e.numerator, denominator: e.denominator, source: "yahoo" });
        else
          insertMovement({
            ...(e.units > 0 ? { fromAccountId: cash, toAccountId: stock, flowKind: "stock_buy" } : { fromAccountId: stock, toAccountId: cash, flowKind: "stock_sell" }),
            amount: 1, currency: "clp", occurredOn: day(e.day), unitsDelta: Math.abs(e.units),
          });
      }
      expect(settleStockSplitRows(stock).filter((r) => r.status !== "present")).toEqual([]);
      const rows = db.prepare(`SELECT occurred_on AS d, units_delta AS u FROM movements WHERE account_id = ? AND flow_kind = 'stock_split'`).all(stock) as { d: string; u: number }[];
      out = { rows: new Map(rows.map((r) => [r.d, r.u])), held: sumUnitsThroughDate(stock, day(28), BROKERAGE_SHARE_UNITS_FLOW_KINDS) };
      throw new Rollback();
    })();
  } catch (e) {
    if (!(e instanceof Rollback)) throw e;
  }
  if (out == null) throw new Error("no rows read");
  return out;
}

describe("split rows over any order of arrival", () => {
  it("are what a day-by-day walk of the ledger gives, whichever trade or split is recorded first", () => {
    fc.assert(
      fc.property(story, ([events, shuffled]) => {
        let held = 0;
        const wanted = new Map<string, number>();
        for (let d = 1; d <= 28; d++) {
          for (const s of events) if (s.kind === "split" && s.day === d && held > 1e-7) {
            const after = (held * s.numerator) / s.denominator;
            wanted.set(day(d), after - held);
            held = after;
          }
          for (const t of events) if (t.kind === "trade" && t.day === d) held += t.units;
        }
        const got = rowsAfter(shuffled);
        expect([...got.rows.keys()].sort()).toEqual([...wanted.keys()].sort());
        for (const [d, units] of wanted) expect(got.rows.get(d)).toBeCloseTo(units, 6);
        expect(got.held).toBeCloseTo(held, 6);
      }),
      { numRuns: 60 }
    );
  });
});
