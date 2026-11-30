import { describe, expect, it } from "vitest";
import { openMonthFacturadoFrameSum } from "./ccBillingViews.js";

describe("openMonthFacturadoFrameSum: one clamp on the frame-valued sum of every currency", () => {
  it("nets a foreign refund against the frame's charges", () => {
    // 100000 pesos of charges and a dollar refund worth -45000 in the frame: 55000, not 100000.
    expect(openMonthFacturadoFrameSum(100000 - 45000, 0)).toBe(55000);
  });

  it("subtracts a pending foreign cuota purchase from the whole sum", () => {
    // 10000 pesos plus a pending dollar cuota purchase worth 90000: the sum is 100000 less 90000 pending.
    expect(openMonthFacturadoFrameSum(10000 + 90000, 90000)).toBe(10000);
  });

  it("clamps once at zero", () => {
    expect(openMonthFacturadoFrameSum(-5000, 0)).toBe(0);
    expect(openMonthFacturadoFrameSum(20000, 30000)).toBe(0);
  });
});
