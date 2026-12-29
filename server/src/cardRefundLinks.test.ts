import { describe, expect, it } from "vitest";
import type { FlowCcExpenseLineRow } from "./flowsExpenses.js";
import { isLinkableRefund, linkablePurchases, withRefundPurchases, type StoredRefundLink } from "./cardRefundLinks.js";
import type { ExpenseLineShaped } from "./expenseLineTypes.js";
import { withLineMoney } from "./lineMoney.js";
import { refundPurchaseIndex } from "./refundPurchaseIndex.js";

function line(partial: Partial<FlowCcExpenseLineRow>): FlowCcExpenseLineRow {
  const purchaseOn = partial.purchase_on ?? "2026-05-10";
  return {
    source: "cc",
    statement_line_id: 1,
    account_id: 42,
    expense_month: purchaseOn.slice(0, 7),
    billing_month: purchaseOn.slice(0, 7),
    purchase_month: purchaseOn.slice(0, 7),
    line_role: "purchase",
    occurred_on: purchaseOn,
    purchase_on: purchaseOn,
    statement_date: "25/05/2026",
    amount_clp: 50_000,
    amount_usd: null,
    amount_usd_at_expense: null,
    merchant: "REFUND TEST SHOP",
    merchant_key: "REFUND TEST SHOP",
    installment_flag: 0,
    nro_cuota_current: 0,
    nro_cuota_total: 0,
    category_slug: "food",
    category_unique: false,
    purchase_key: `line-pr:refund-test-${partial.statement_line_id ?? 1}`,
    purchase_notes: "",
    big_group_slug: null,
    origin_label: "4242",
    origin: { kind: "card", account_name: null, card_last4: null, additional: false },
    origin_card_last4: null,
    primary_card_last4: null,
    flow_id: 1000 + (partial.statement_line_id ?? 1),
    ...partial,
  };
}

/** A card credit of 12.000 on 2026-06-02 (a partial refund). */
const credit = (partial: Partial<FlowCcExpenseLineRow> = {}) =>
  line({ statement_line_id: 9, purchase_on: "2026-06-02", amount_clp: -12_000, card_refund: true, category_slug: "unclassified", ...partial });

const run = (lines: readonly FlowCcExpenseLineRow[], links: Record<number, number> = {}, plan: (flow: number) => number | null = () => null) =>
  withRefundPurchases(
    lines as ExpenseLineShaped[],
    new Map(Object.entries(links).map(([refund, purchase]): [number, StoredRefundLink[]] => [Number(refund), [{ purchase_flow_id: purchase, amount_minor: null, currency: null }]])),
    plan,
    "2026-06-20"
  ).find((l) => l.statement_line_id === 9)!;

describe("the purchases of a card credit", () => {
  const lines = withLineMoney([
    line({ statement_line_id: 1, purchase_on: "2026-05-10", amount_clp: 50_000 }),
    line({ statement_line_id: 2, purchase_on: "2026-05-20", amount_clp: 30_000, merchant: "OTHER STORE", merchant_key: "OTHER STORE" }),
    line({ statement_line_id: 3, purchase_on: "2026-05-21", amount_clp: 5_000 }),
    line({ statement_line_id: 4, purchase_on: "2026-06-05", amount_clp: 50_000 }),
    line({ statement_line_id: 5, purchase_on: "2026-05-15", amount_clp: 50_000, account_id: 32 }),
    line({ statement_line_id: 6, purchase_on: "2026-01-15", amount_clp: 50_000 }),
    line({ statement_line_id: 7, purchase_on: "2026-05-15", amount_clp: 50_000, category_slug: "no_cuenta" }),
    credit(),
  ]);

  it("may be its own card's spending up to its day; a deposit's, any account's", () => {
    const ids = (refund: FlowCcExpenseLineRow) => linkablePurchases(refundPurchaseIndex(lines), refund).map((p) => p.line.statement_line_id).sort();
    expect(ids(lines.at(-1)!)).toEqual([1, 2, 3, 6]);
    const [back] = withLineMoney([credit({ source: "checking", account_id: 7, card_refund: undefined, checking_refund: true })]);
    expect(ids(back!)).toEqual([1, 2, 3, 5, 6]);
  });

  it("suggests the one of its own merchant in the window worth at least the credit, and none when two fit", () => {
    expect(run(lines).refund_suggestion).toMatchObject({ flow_id: 1001, purchase_date: "2026-05-10", amount: { value: 50_000, currency: "clp" } });
    const twice = withLineMoney([...lines, line({ statement_line_id: 8, purchase_on: "2026-05-25", amount_clp: 40_000 })]);
    expect(run(twice).refund_suggestion).toBeUndefined();
  });

  it("never suggests a purchase for a deposit", () => {
    const back = credit({ source: "checking", account_id: 7, card_refund: undefined, checking_refund: true });
    expect(run(withLineMoney([...lines.slice(0, -1), back])).refund_suggestion).toBeUndefined();
  });

  it("names the linked purchase as the person's", () => {
    const linked = run(lines, { 1009: 1002 });
    expect(linked.refund_of).toMatchObject({ line_id: 2, purchase_date: "2026-05-20", merchant: "OTHER STORE", manual: true });
    expect(linked.refund_suggestion).toBeUndefined();
    expect(isLinkableRefund(linked)).toBe(true);
  });

  it("follows a purchase a cuota plan took over to the plan's whole price", () => {
    const total = { line_role: "installment_purchase_total", installment_purchase_id: 30, amount_clp: 90_000, flow_id: 1030 } as const;
    const withPlan = withLineMoney([...lines, line({ statement_line_id: -30, purchase_on: "2026-05-12", ...total })]);
    // Flow 1099 was a one-shot line plan 30 superseded: no expense line carries it.
    expect(run(withPlan, { 1009: 1099 }, (flow) => (flow === 1099 ? 30 : null)).refund_of).toMatchObject({ line_id: -30, manual: true });
  });

  it("only a refund no document pairs is linkable", () => {
    expect(isLinkableRefund(lines[0]!)).toBe(false);
    const paired = withLineMoney([credit({ refund_of: { line_id: 1, purchase_key: "line-pr:x", purchase_date: "2026-05-10", merchant: "X" } })])[0]!;
    expect(isLinkableRefund(paired)).toBe(false);
  });
});
