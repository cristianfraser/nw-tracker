import { describe, expect, it } from "vitest";
import { EMPTY_OFFSET } from "./offsets.js";
import { lossOffsetItems } from "./payload.js";
import type { F22Draft } from "./types.js";

type Input = Parameters<typeof lossOffsetItems>[0];

/** Only the fields the list reads; the rest of a draft's blocks are irrelevant here. */
function draft(over: {
  cryptoSales?: { date: string; coin: string; gainDecemberClp: number }[];
  foreign?: { date: string; accountName: string; result: number }[];
  redemptions?: { date: string; accountName: string; resultClp: number }[];
  parts: F22Draft["lossOffset"]["parts"];
}): Input {
  const foreign = over.foreign ?? [];
  return {
    crypto: { sales: over.cryptoSales ?? [] },
    foreignShares: {
      defaultMode: "usd_31dic",
      disposals: foreign.map((f) => ({ date: f.date, accountName: f.accountName, resultClp: { usd_31dic: f.result, clp_ipc: 0 } })),
      totalClp: { usd_31dic: foreign.reduce((s, f) => s + f.result, 0), clp_ipc: 0 },
    },
    lossOffset: {
      ...EMPTY_OFFSET,
      parts: over.parts,
      fundRedemptions: (over.redemptions ?? []).map((r) => ({ ...r, proceedsClp: 0, costClp: 0 })),
    },
  } as unknown as Input;
}

const part = (source: F22Draft["lossOffset"]["parts"][number]["source"], gainClp: number, lossClp = 0) => ({ source, gainClp, lossClp });

describe("lossOffsetItems", () => {
  it("lists each sale and redemption, and a rest row for what no sale explains", () => {
    const items = lossOffsetItems(
      draft({
        cryptoSales: [{ date: "2026-05-02", coin: "BTC-USD", gainDecemberClp: -40_000 }],
        redemptions: [
          { date: "2026-08-10", accountName: "Goal B", resultClp: 300_000 },
          { date: "2026-03-01", accountName: "Goal A", resultClp: 200_000 },
        ],
        // Funds and interest: 500.000 from the redemptions plus 80.000 of interest.
        parts: [part("crypto", 0, 40_000), part("foreign_dividends", 9_000), part("funds_interest", 580_000)],
      })
    );
    expect(items).toEqual([
      { source: "crypto", kind: "sale", date: "2026-05-02", name: "BTC", result_clp: -40_000 },
      { source: "foreign_dividends", kind: "total", date: null, name: null, result_clp: 9_000 },
      { source: "funds_interest", kind: "sale", date: "2026-03-01", name: "Goal A", result_clp: 200_000 },
      { source: "funds_interest", kind: "sale", date: "2026-08-10", name: "Goal B", result_clp: 300_000 },
      { source: "funds_interest", kind: "rest", date: null, name: null, result_clp: 80_000 },
    ]);
  });

  it("lists foreign share sales by their own net, even when the pool takes nothing", () => {
    const items = lossOffsetItems(
      draft({
        foreign: [
          { date: "2026-02-01", accountName: "VOO", result: 100_000 },
          { date: "2026-06-01", accountName: "QQQ", result: -250_000 },
        ],
        parts: [part("foreign_shares", 0)],
      })
    );
    expect(items.map((i) => [i.name, i.result_clp])).toEqual([
      ["VOO", 100_000],
      ["QQQ", -250_000],
    ]);
  });
});
