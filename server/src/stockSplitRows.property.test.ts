import fc from "fast-check";
import { addDaysIso } from "nw-tracker-contracts";
import { describe, expect, it } from "vitest";
import { db } from "./db.js";
import { equityBrokerHoldings } from "./equityBrokerHoldings.js";
import { recordEquitySplit } from "./equitySplits.js";
import { loadEquityTaxLotEvents } from "./equityTaxLotEvents.js";
import { sumUnitsThroughDate } from "./movementTransfer.js";
import { deleteMovements, insertMovement, restateMovementDay, setMovementUnits, settleStockSplitRows } from "./movementWrites.js";
import { BROKERAGE_SHARE_UNITS_FLOW_KINDS } from "./shareUnitsFlowKinds.js";
import { realizeTaxLots } from "./taxLots.js";
import { APP_EVIDENCE } from "./flows/movementEvidence.js";

const TICKER = "VTSPLPRP.SN";
const DAYS = 60;
const day = (n: number) => addDaysIso("2026-03-01", n);

type Split = { op: "split"; day: number; ratio: readonly [number, number] };
/** `target` picks one of the trades on file then, by position. */
type Op =
  | { op: "trade"; day: number; units: number; broker: 0 | 1 }
  | { op: "delete"; target: number }
  | { op: "redate"; target: number; day: number }
  | { op: "resize"; target: number; units: number }
  | Split;

const dayIn = fc.integer({ min: 0, max: DAYS });
const shares = fc.integer({ min: 1, max: 50_000 }).map((n) => n / 1000);
const trade = fc
  .record({ day: dayIn, units: shares, sale: fc.integer({ min: 0, max: 2 }), broker: fc.constantFrom(0 as const, 1 as const) })
  .map((t): Op => ({ op: "trade", day: t.day, units: t.sale === 0 ? -t.units : t.units, broker: t.broker }));
const target = fc.nat(20);
const change = fc.oneof(
  target.map((t): Op => ({ op: "delete", target: t })),
  fc.tuple(target, dayIn).map(([t, d]): Op => ({ op: "redate", target: t, day: d })),
  fc.tuple(target, shares).map(([t, u]): Op => ({ op: "resize", target: t, units: u }))
);
const ratio = fc.constantFrom([2, 1] as const, [3, 1] as const, [20, 1] as const, [3, 2] as const, [1, 4] as const, [1, 10] as const);
/** None to three splits, further apart than the window that makes two dates one split. */
const splits = fc
  .tuple(fc.nat(10), fc.nat(10), fc.nat(10), ratio, ratio, ratio)
  .chain(([a, b, c, x, y, z]) =>
    fc.subarray<Op>([
      { op: "split", day: 2 + a, ratio: x },
      { op: "split", day: 22 + b, ratio: y },
      { op: "split", day: 42 + c, ratio: z },
    ])
  );
const story = fc
  .tuple(fc.array(trade, { minLength: 1, maxLength: 9 }), fc.array(change, { maxLength: 5 }), splits)
  .chain(([t, c, s]) => {
    const all = [...t, ...c, ...s];
    return fc.shuffledSubarray(all, { minLength: all.length, maxLength: all.length });
  });

type Trade = { id: number; day: number; units: number; broker: 0 | 1 };

/** A walk of the calendar over the trades and splits themselves, reading nothing the server derived. */
function walk(trades: readonly Trade[], recorded: readonly Split[]) {
  const held: [number, number] = [0, 0];
  const rows = new Map<string, number>();
  for (let d = 0; d <= DAYS; d++) {
    for (const s of recorded) {
      const total = held[0] + held[1];
      if (s.day !== d || total <= 1e-7) continue;
      const [n, per] = s.ratio;
      rows.set(day(d), (total * n) / per - total);
      held[0] = (held[0] * n) / per;
      held[1] = (held[1] * n) / per;
    }
    for (const t of trades) if (t.day === d) held[t.broker] += t.units;
  }
  return { held, rows };
}

class Rollback extends Error {}

function replay(ops: readonly Op[]): void {
  try {
    db.transaction(() => {
      const leaf = db.prepare(`SELECT id FROM asset_groups WHERE slug LIKE 'brokerage_acciones__%' LIMIT 1`).get() as { id: number };
      const account = (name: string, ticker: string | null) =>
        Number(db.prepare(`INSERT INTO accounts (asset_group_id, name, equity_ticker) VALUES (?, ?, ?)`).run(leaf.id, `vitest split property ${name}`, ticker).lastInsertRowid);
      const stock = account("stock", TICKER);
      const cash = [account("cash A", null), account("cash B", null)] as const;
      const trades: Trade[] = [];
      const recorded: Split[] = [];
      for (const o of ops) {
        if (o.op === "split") {
          recorded.push(o);
          recordEquitySplit({ ticker: TICKER, ex_date: day(o.day), numerator: o.ratio[0], denominator: o.ratio[1], source: "yahoo" });
        } else if (o.op === "trade") {
          const id = insertMovement({
            ...(o.units > 0
              ? { fromAccountId: cash[o.broker], toAccountId: stock, flowKind: "stock_buy" }
              : { fromAccountId: stock, toAccountId: cash[o.broker], flowKind: "stock_sell" }),
            amount: 1, currency: "clp", occurredOn: day(o.day), unitsDelta: Math.abs(o.units),
            evidence: APP_EVIDENCE,
          });
          trades.push({ id, day: o.day, units: o.units, broker: o.broker });
        } else if (trades.length > 0) {
          const at = o.target % trades.length;
          const t = trades[at]!;
          if (o.op === "delete") {
            deleteMovements([t.id]);
            trades.splice(at, 1);
          } else if (o.op === "redate") {
            restateMovementDay(t.id, day(o.day));
            t.day = o.day;
          } else {
            setMovementUnits(t.id, o.units);
            t.units = Math.sign(t.units) * o.units;
          }
        }
        const want = walk(trades, recorded);
        const rows = db
          .prepare(`SELECT occurred_on AS d, units_delta AS u FROM movements WHERE account_id = ? AND flow_kind = 'stock_split' ORDER BY occurred_on`)
          .all(stock) as { d: string; u: number }[];
        expect(rows.map((r) => r.d)).toEqual([...want.rows.keys()]);
        for (const r of rows) expect(r.u).toBeCloseTo(want.rows.get(r.d)!, 6);
        expect(sumUnitsThroughDate(stock, day(DAYS), BROKERAGE_SHARE_UNITS_FLOW_KINDS)).toBeCloseTo(want.held[0] + want.held[1], 6);
      }
      expect(settleStockSplitRows(stock).filter((r) => r.status !== "present")).toEqual([]);
      const { held } = walk(trades, recorded);
      if (held[0] + held[1] > 1e-6) {
        const at = new Map(equityBrokerHoldings(stock, day(DAYS), null).map((h) => [h.cash_account_id, h.units]));
        for (const b of [0, 1] as const) expect(at.get(cash[b]) ?? 0).toBeCloseTo(held[b], 6);
      }
      // The lots hold what the position does wherever no sale outruns its purchases.
      if (trades.every((t) => t.units > 0)) {
        const { openLots } = realizeTaxLots(loadEquityTaxLotEvents(stock).events, "fifo");
        expect(openLots.reduce((s, l) => s + l.units, 0)).toBeCloseTo(held[0] + held[1], 6);
        expect(openLots.reduce((s, l) => s + l.cost, 0)).toBe(trades.length);
      }
      throw new Rollback();
    })();
  } catch (e) {
    if (!(e instanceof Rollback)) throw e;
  }
}

describe("split rows over any order of arrival", () => {
  it("are what a walk of the calendar gives after every purchase, sale, change, deletion and split, whichever comes first", () => {
    fc.assert(fc.property(story, replay), { numRuns: 200 });
  });
});
