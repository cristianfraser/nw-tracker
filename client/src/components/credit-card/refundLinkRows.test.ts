/** A linked refund on the lists: the part where its purchase is, the purchase it paid back, and the picker. */
import { describe, expect, it } from "vitest";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { DisplayPreferencesProvider } from "../../context/DisplayPreferencesContext";
import { formatMoney } from "../../format";
import i18n from "../../i18n";
import { queryKeys } from "../../queries/keys";
import type { FlowCcExpenseLineRow, RefundCandidate, RefundCandidatesResponse } from "../../types";
import { CreditCardExpenseLinesTable, RefundLinkControl, RefundPurchasesPicker } from "./CreditCardExpenseLinesTable";
import { expenseLineRowKey } from "./CreditCardExpenseLinesSelection";

const REF = "expenses.creditCard.lineRow.refund";
const clp = (value: number) => ({ value, currency: "clp" });
const line = (over: Partial<FlowCcExpenseLineRow>): FlowCcExpenseLineRow => ({
  source: "checking",
  statement_line_id: 7,
  account_id: 3,
  expense_month: "2025-03",
  billing_month: "2025-03",
  purchase_month: "2025-03",
  line_role: "purchase",
  occurred_on: "2025-03-05",
  purchase_on: "2025-03-05",
  statement_date: "",
  amount: clp(-20_000),
  converted: null,
  value_clp: -20_000,
  name: { kind: "text", text: "Vitest shop" },
  merchant_key: "VITEST",
  category_slug: "food",
  category_unique: false,
  installment_flag: 0,
  nro_cuota_current: null,
  nro_cuota_total: null,
  purchase_key: "k",
  purchase_notes: "",
  big_group_slug: null,
  origin: { kind: "checking", account_id: 3, label: "Bank" },
  origin_label: "Bank",
  ...over,
} as FlowCcExpenseLineRow);

function render(node: ReactElement, client = new QueryClient()): string {
  return renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(DisplayPreferencesProvider, null, node)));
}

const part = (seq: number, over: Partial<FlowCcExpenseLineRow> = {}) =>
  line({ refund_part: { seq, received_on: "2025-08-15", whole: clp(45_000) }, category_from_purchase: true, can_link_refund: true, ...over });

describe("a linked refund's rows", () => {
  it("says when the money came, and gives no category of its own to change", () => {
    const html = render(createElement(CreditCardExpenseLinesTable, { lines: [part(1)], categories: [], emptyLabel: "", unit: "clp" }));
    expect(html).toContain("2025-03-05");
    expect(html).toContain(i18n.t(`${REF}.received`, { date: "2025-08-15" }));
    expect(html).not.toContain(i18n.t("expenses.creditCard.lineRow.categoryPickerAria", { category: i18n.t("expenses.creditCard.categories.unclassified") }));
  });

  it("says on the purchase that all or part of it came back", () => {
    const refunds = [{ received_on: "2025-08-15", amount: clp(20_000) }];
    const html = (whole: boolean) =>
      render(createElement(CreditCardExpenseLinesTable, { lines: [line({ amount: clp(60_000), refunded: { refunds, whole } })], categories: [], emptyLabel: "", unit: "clp" }));
    expect(html(false)).toContain(i18n.t(`${REF}.refundedPart`, { amount: formatMoney(clp(20_000)) }));
    expect(html(true)).toContain(i18n.t(`${REF}.refundedWhole`));
  });

  it("says that a linked refund filed outside spending counts no link", () => {
    const paused = line({ refund_links_paused: true, can_link_refund: true, category_slug: "no_cuenta" });
    const html = render(createElement(RefundLinkControl, { line: paused, failure: { error: null, onError: () => {}, clear: () => {} } }));
    expect(html).toContain(i18n.t(`${REF}.paused`));
    expect(html).toContain(i18n.t(`${REF}.unlink`));
    expect(html).not.toContain(i18n.t(`${REF}.change`));
  });

  it("keeps the parts of one refund apart in a list", () => {
    expect(expenseLineRowKey(part(1))).not.toBe(expenseLineRowKey(part(2)));
  });
});

describe("RefundPurchasesPicker", () => {
  const refund = { source: "checking" as const, account_id: 3, line_id: 7 };
  const purchase = (flow_id: number): RefundCandidate => ({
    flow_id,
    purchase_date: "2025-03-05",
    name: { kind: "text", text: `Vitest shop ${flow_id}` },
    amount: clp(60_000),
    converted: null,
    refundable: clp(60_000),
    origin_label: "Card",
    merchant_match: false,
  });
  const picker = (over: Partial<RefundCandidatesResponse>) => {
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
    client.setQueryData(queryKeys.refundCandidates("clp", refund, ""), { unit: "clp", linked: [], candidates: [], more: false, ...over });
    return render(createElement(RefundPurchasesPicker, { refund, whole: clp(45_000), busy: false, onSave: () => {}, onClose: () => {} }), client);
  };

  it("ticks what is linked, with the part a person said, and lists the others unticked", () => {
    const html = picker({ linked: [{ ...purchase(1), part: clp(12_000), stated: true }], candidates: [purchase(2)] });
    expect(html.match(/type="checkbox"/g)).toHaveLength(2);
    expect(html.match(/checked=""/g)).toHaveLength(1);
    expect(html).toContain('value="12000"');
    expect(html).toContain(i18n.t(`${REF}.partAria`, { name: "Vitest shop 1", amount: formatMoney(clp(60_000)) }));
  });

  it("says so when nothing fits", () => {
    expect(picker({})).toContain(i18n.t(`${REF}.empty`));
  });
});
