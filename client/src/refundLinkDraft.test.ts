import { describe, expect, it } from "vitest";
import { linkedChoices, refundLinkPurchases, toggleChoice } from "./refundLinkDraft";
import type { RefundCandidate } from "./types";

const purchase = (flow_id: number): RefundCandidate => ({
  flow_id,
  purchase_date: "2025-05-01",
  name: { kind: "text", text: `STORE ${flow_id}` },
  amount: { value: 90_000, currency: "clp" },
  converted: null,
  refundable: { value: 90_000, currency: "clp" },
  origin_label: "Card",
  merchant_match: false,
});

describe("the purchases a refund is linked to, as typed", () => {
  it("opens with what is linked: a part the app dealt stays empty, so it is dealt again", () => {
    const part = { value: 12_000, currency: "clp" };
    const choices = linkedChoices([{ ...purchase(1), part, stated: true }, { ...purchase(2), part }]);
    expect(refundLinkPurchases(choices)).toEqual({ ok: true, purchases: [{ flow_id: 1, amount: 12_000 }, { flow_id: 2, amount: null }] });
  });

  it("ticks and unticks a purchase, and stops at a part that is no amount", () => {
    const two = toggleChoice(toggleChoice([], purchase(1)), purchase(2));
    expect(toggleChoice(two, purchase(1)).map((c) => c.purchase.flow_id)).toEqual([2]);
    expect(refundLinkPurchases([{ ...two[0]!, part: "12 mil" }, two[1]!]).ok).toBe(false);
  });
});
