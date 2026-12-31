import { describe, expect, it } from "vitest";
import { compareFlowRowsForDisplay, intraDayFlowRank } from "./brokerageFlowMovement.js";
import { db } from "./db.js";
import { APP_EVIDENCE } from "./flows/movementEvidence.js";
import { insertMovement } from "./movementWrites.js";

type Row = { id: number; occurred_on: string; flow_kind: string | null };

function sorted(rows: Row[]): number[] {
  return [...rows].sort(compareFlowRowsForDisplay).map((r) => r.id);
}

describe("intraDayFlowRank", () => {
  it("orders the cash pipeline: inflows < transfers < sell < fx < buy < withdrawal", () => {
    const ranks = [
      "deposit",
      null,
      "stock_sell",
      "fx_exchange",
      "stock_buy",
      "withdrawal",
    ].map(intraDayFlowRank);
    expect(ranks).toEqual([...ranks].sort((a, b) => a - b));
    expect(new Set(ranks).size).toBe(ranks.length);
  });
});

describe("compareFlowRowsForDisplay", () => {
  it("renders a same-day funding chain newest-first regardless of entry order", () => {
    // Entered out of order: fx and buys first (low ids), the funding transfer last.
    const rows: Row[] = [
      { id: 11, occurred_on: "2097-07-01", flow_kind: "fx_exchange" },
      { id: 14, occurred_on: "2097-07-01", flow_kind: "stock_buy" },
      { id: 17, occurred_on: "2097-07-01", flow_kind: null },
    ];
    // Top-to-bottom: buy, fx, the plain transfer that funds them.
    expect(sorted(rows)).toEqual([14, 11, 17]);
  });

  it("sorts by date before intra-day rank", () => {
    const rows: Row[] = [
      { id: 1, occurred_on: "2097-07-02", flow_kind: "deposit" },
      { id: 2, occurred_on: "2097-07-01", flow_kind: "stock_buy" },
    ];
    expect(sorted(rows)).toEqual([1, 2]);
  });

  it("keeps id DESC as the tie-break within a rank", () => {
    // Two movements on file that state the same, so only their ids tell them apart.
    const { id: accountId } = db.prepare(`SELECT id FROM accounts ORDER BY id LIMIT 1`).get() as { id: number };
    const insert = () => insertMovement({ accountId, amount: 1_000, currency: "clp", occurredOn: "2097-07-01", note: "vitest-flow-order-tie", evidence: APP_EVIDENCE });
    const [first, second] = [insert(), insert()];
    try {
      const rows: Row[] = [first, second].map((id) => ({ id, occurred_on: "2097-07-01", flow_kind: "stock_buy" }));
      expect(sorted(rows)).toEqual([second, first]);
    } finally {
      db.prepare(`DELETE FROM movements WHERE id IN (?, ?)`).run(first, second);
    }
  });
});
