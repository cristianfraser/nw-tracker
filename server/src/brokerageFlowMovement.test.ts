import { describe, expect, it } from "vitest";
import { compareFlowRowsForDisplay, intraDayFlowRank } from "./brokerageFlowMovement.js";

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
    // Entered out of order: fx and buys first (low ids), funding transfers last.
    const rows: Row[] = [
      { id: 11, occurred_on: "2097-07-01", flow_kind: "fx_exchange" },
      { id: 14, occurred_on: "2097-07-01", flow_kind: "stock_buy" },
      { id: 18, occurred_on: "2097-07-01", flow_kind: null },
      { id: 17, occurred_on: "2097-07-01", flow_kind: null },
    ];
    // Top-to-bottom: buy, fx, plain transfers (funding, entry order via id).
    expect(sorted(rows)).toEqual([14, 11, 18, 17]);
  });

  it("sorts by date before intra-day rank", () => {
    const rows: Row[] = [
      { id: 1, occurred_on: "2097-07-02", flow_kind: "deposit" },
      { id: 2, occurred_on: "2097-07-01", flow_kind: "stock_buy" },
    ];
    expect(sorted(rows)).toEqual([1, 2]);
  });

  it("keeps id DESC as the tie-break within a rank", () => {
    const rows: Row[] = [
      { id: 5, occurred_on: "2097-07-01", flow_kind: "stock_buy" },
      { id: 9, occurred_on: "2097-07-01", flow_kind: "stock_buy" },
    ];
    expect(sorted(rows)).toEqual([9, 5]);
  });
});
