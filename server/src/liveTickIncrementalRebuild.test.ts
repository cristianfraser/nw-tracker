import { describe, expect, it } from "vitest";
import { listCreditCardMasterAccountIds } from "./creditCardTree.js";
import { installLiveTickCleanup, tickParity } from "./test/liveTickParity.js";

/**
 * A live-quote tick rebuilt on the kept history serves what a rebuild from an empty cache
 * serves: every price and the dollar moving, unscoped and scoped.
 * Shared cases and cleanup: `test/liveTickParity.ts`.
 */
installLiveTickCleanup();

describe("live-quote tick: incremental rebuild == full rebuild", () => {
  // The live fx moves card payloads too: an unpaid facturación's dollars (the «Upcoming»
  // tile, the flows overview's card spend) are priced at the live rate.
  it("serves byte-identical payloads in CLP and USD after the quotes and the live fx move", async () => {
    const { differing, moved } = await tickParity(1.03, 1.0075);
    expect(differing).toEqual([]);
    // The tick reached the payloads (otherwise the comparison above proves nothing).
    expect(moved).toBe(true);
  }, 300_000);

  // A scoped tick (the poll names what moved) drops only what read a moved price.
  it("a scoped tick of every price and the dollar serves the same payloads as a full rebuild", async () => {
    const { differing, moved, keptKeys } = await tickParity(1.03, 1.0075, { scoped: true });
    expect(differing).toEqual([]);
    expect(moved).toBe(true);
    // A card's billing detail keeps its base part (statement frame, ledger payload) and re-applies
    // only the live dollar rate on top (`ccBillingDetailCache.ts`).
    // The daily series keep their past part (values on past days, flow legs, deposit cums).
    expect(keptKeys).toContain("hist.daily_series_past");
    // The ledger accounts keep their closed months' rows; only the current month's is rebuilt.
    expect(keptKeys).toContain("hist.ledger_closed_month_rows");
    // So do the invested accounts (valuation-series rows: stocks, funds, coins, AFP, cards).
    expect(keptKeys).toContain("hist.valuation_closed_month_perf_rows");
    // Their valuation series keep the date grid and the past rows of the plain lines; only
    // today's point and the current month-end are walked again.
    expect(keptKeys).toContain("hist.valuation_chart_grid");
    expect(keptKeys).toContain("hist.valuation_chart_past_points");
    // (A card that never billed in dollars reads no live rate and keeps its bundle too.)
    const kept = new Set(keptKeys);
    const ratesReapplied = listCreditCardMasterAccountIds().filter(
      (id) => kept.has(`cc.billing_detail|${id}|base`) && !kept.has(`cc.billing_detail|${id}`)
    );
    expect(ratesReapplied.length).toBeGreaterThan(0);
  }, 300_000);

});
