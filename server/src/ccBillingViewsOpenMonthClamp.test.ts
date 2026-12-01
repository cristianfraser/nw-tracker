import { describe, expect, it } from "vitest";
import { openMonthFacturadoFrameSum } from "./ccBillingViews.js";

// One statement model per card currency (docs/card-statement-streams-plan.md): each stream's open
// month is clamped on its own, the primary statement's rule applied per stream. Before S2 one clamp
// acted on the frame-valued sum of every currency, so a dollar refund netted the pesos billed.
describe("openMonthFacturadoFrameSum: the open-month clamp of one stream", () => {
  it("does not net another stream's refund: each stream is clamped on its own", () => {
    // 100000 pesos of charges, and a dollar stream whose cycle nets a 45 dollar refund.
    expect(openMonthFacturadoFrameSum(100000, 0)).toBe(100000);
    expect(openMonthFacturadoFrameSum(-45, 0)).toBe(0);
  });

  it("subtracts the stream's own pending cuota purchases", () => {
    expect(openMonthFacturadoFrameSum(100000, 90000)).toBe(10000);
  });

  it("clamps at zero", () => {
    expect(openMonthFacturadoFrameSum(-5000, 0)).toBe(0);
    expect(openMonthFacturadoFrameSum(20000, 30000)).toBe(0);
  });
});
