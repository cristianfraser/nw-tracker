import { describe, expect, it } from "vitest";
import { formatMoney } from "./format";
import i18n from "./i18n";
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

const REFUND = { value: 100_000, currency: "clp" };

describe("the purchases a refund is linked to, as typed", () => {
  it("opens with what is linked: a part the app dealt stays empty, so it is dealt again", () => {
    const part = { value: 12_000, currency: "clp" };
    const choices = linkedChoices([{ ...purchase(1), part, stated: true }, { ...purchase(2), part }]);
    expect(refundLinkPurchases(choices, REFUND)).toEqual({ ok: true, purchases: [{ flow_id: 1, amount: 12_000 }, { flow_id: 2, amount: null }] });
  });

  it("ticks and unticks a purchase, and stops at a part that is no amount", () => {
    const two = toggleChoice(toggleChoice([], purchase(1)), purchase(2));
    expect(toggleChoice(two, purchase(1)).map((c) => c.purchase.flow_id)).toEqual([2]);
    expect(refundLinkPurchases([{ ...two[0]!, part: "12 mil" }, two[1]!], REFUND).ok).toBe(false);
    for (const part of ["0", "-5", "10,5"]) expect(refundLinkPurchases([{ ...two[0]!, part }], REFUND).ok, part).toBe(false);
  });

  it("reads a part in the refund's currency, whatever the purchase was in", () => {
    const inPesos = { ...purchase(1), amount: { value: 50, currency: "usd" }, refundable: { value: 45_000, currency: "clp" } };
    expect(refundLinkPurchases([{ purchase: inPesos, part: "40000" }], REFUND).ok).toBe(true);
    const inDollars = { ...purchase(1), refundable: { value: 94.5, currency: "usd" } };
    const dollars = (part: string) => refundLinkPurchases([{ purchase: inDollars, part }], { value: 100, currency: "usd" }).ok;
    expect([dollars("94.5"), dollars("94.51")]).toEqual([true, false]);
  });

  it("says which part is beyond what is left of its purchase, or of the refund", () => {
    const typed = (...parts: string[]) => refundLinkPurchases(parts.map((part, i) => ({ purchase: purchase(i + 1), part })), REFUND);
    const said = (key: string, vars: Record<string, string>) => ({ ok: false, message: i18n.t(`expenses.creditCard.lineRow.refund.${key}`, vars) });
    expect(typed("90001")).toEqual(said("partTooBig", { name: "STORE 1", amount: formatMoney({ value: 90_000, currency: "clp" }) }));
    expect(typed("60000", "40001")).toEqual(said("partsTooBig", { amount: formatMoney(REFUND) }));
    expect(typed("60000", "40000", "")).toEqual(said("nothingLeft", { name: "STORE 3" }));
    expect(typed("60000", "40000").ok).toBe(true);
  });
});
