/**
 * Where a linked refund counts as spending, through the pipeline step (`withRefundPurchases`) and the two month
 * surfaces: the gastos rows (the flows overview's expenses) and the Expenses page by spending day.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { CcInstallmentGastosMode } from "./ccExpensePeriodMonth.js";
import { buildAdditionalCardsSummary } from "./additionalCardReimbursements.js";
import { withRefundPurchases, type StoredRefundLink } from "./cardRefundLinks.js";
import { isLinkableRefund } from "./cardRefundLinks.js";
import { withExpenseLineShapes } from "./expenseLineShapes.js";
import type { ExpenseLineShaped, FlowCcExpenseLineRow } from "./expenseLineTypes.js";
import { gastosMonthRows } from "./flowsExpensesGastos.js";
import { selectSpentLines, type SpentDayContext } from "./flowsExpensesSpent.js";
import { isGastosRefundLine } from "./gastosMesCounting.js";
import { withLineMoney } from "./lineMoney.js";
import { dealCoins, spendingLines } from "./refundPlacement.js";
import { toWireExpenseLine } from "./wireExpenseLine.js";

const TODAY = "2026-12-20";
const CTX: SpentDayContext = { today: TODAY, closeOf: (_account, month) => `${month}-25` };
const CATEGORIES = [
  { slug: "food", parent_slug: null },
  { slug: "home", parent_slug: null },
  { slug: "unclassified", parent_slug: null },
  { slug: "additional_card", parent_slug: null },
];

type Draft = Partial<FlowCcExpenseLineRow> & { amount_clp: number };

function line(id: number, day: string, partial: Draft): FlowCcExpenseLineRow {
  const month = day.slice(0, 7);
  return {
    source: "cc",
    statement_line_id: id,
    account_id: 42,
    expense_month: month,
    billing_month: month,
    purchase_month: month,
    line_role: "purchase",
    occurred_on: day,
    purchase_on: day,
    statement_date: "",
    amount_usd: null,
    amount_usd_at_expense: null,
    merchant: "REFUND TEST SHOP",
    merchant_key: "REFUND TEST SHOP",
    installment_flag: 0,
    nro_cuota_current: null,
    nro_cuota_total: 0,
    category_slug: "food",
    category_unique: false,
    purchase_key: `line-pr:refund-placement-${id}`,
    purchase_notes: "",
    big_group_slug: null,
    origin_label: "4242",
    origin: { kind: "card", account_name: null, card_last4: null, additional: false },
    origin_card_last4: null,
    primary_card_last4: null,
    flow_id: 1000 + id,
    billing_value: { value: partial.amount_clp, currency: "clp" },
    ...partial,
  };
}

const deposit = (id: number, day: string, clp: number, partial: Partial<FlowCcExpenseLineRow> = {}) =>
  line(id, day, { source: "checking", account_id: 7, amount_clp: -clp, checking_refund: true, category_slug: "home", billing_value: undefined, ...partial });
const credit = (id: number, day: string, clp: number, partial: Partial<FlowCcExpenseLineRow> = {}) =>
  line(id, day, { amount_clp: -clp, card_refund: true, first_seen_on: day, category_slug: "unclassified", ...partial });

const finished = (lines: FlowCcExpenseLineRow[]) =>
  withExpenseLineShapes(withLineMoney(lines), { isGastosRefundLine, isLinkableRefund, cardBillingCurrency: () => "clp" }) as unknown as ExpenseLineShaped[];

type Links = Record<number, Record<number, number | null>>;
/** Refund id → purchase id → the part said (null = not said). */
function run(lines: FlowCcExpenseLineRow[], links: Links, currency = "clp") {
  const stored = new Map(
    Object.entries(links).map(([refund, parts]) => [
      1000 + Number(refund),
      Object.entries(parts).map(([p, a]): StoredRefundLink => ({ purchase_flow_id: 1000 + Number(p), amount_minor: a, currency: a == null ? null : currency })),
    ])
  );
  return withRefundPurchases(finished(lines), stored, () => null, TODAY);
}

/** Spending by month on the gastos rows, checked equal to the Expenses page's. */
function spending(lines: readonly FlowCcExpenseLineRow[], mode: CcInstallmentGastosMode = "split", unit = "clp"): Record<string, number> {
  const rows = gastosMonthRows(lines, mode, unit).filter((r) => r.gastos_mes !== 0);
  const byMonth = Object.fromEntries(rows.map((r) => [r.period_month, r.gastos_mes]).sort());
  const opts = { unit, mode, level: "category" as const, excludedBigGroups: new Set<string>(), includePreTax: false };
  for (const [month, value] of Object.entries(byMonth)) {
    if (`${month}-25` > TODAY && month >= TODAY.slice(0, 7)) continue;
    expect(selectSpentLines(lines, CATEGORIES, opts, { month: String(month), day: null, category: null }, TODAY, CTX).total).toBe(value);
  }
  return byMonth;
}

const at = (lines: readonly FlowCcExpenseLineRow[], id: number) => lines.find((l) => l.statement_line_id === id)!;

describe("a linked refund lowers spending where its purchases are", () => {
  it("a deposit months later pays back three card purchases, each in its month and category", () => {
    const lines = [
      line(1, "2026-03-05", { amount_clp: 60_000 }),
      line(2, "2026-03-20", { amount_clp: 30_000, category_slug: "home" }),
      line(3, "2026-04-02", { amount_clp: 10_000 }),
      deposit(9, "2026-08-15", 50_000),
    ];
    expect(spending(run(lines, {}))).toEqual({ "2026-03": 90_000, "2026-04": 10_000, "2026-08": -50_000 });
    const linked = run(lines, { 9: { 1: null, 2: null, 3: null } });
    expect(spending(linked)).toEqual({ "2026-03": 45_000, "2026-04": 5_000 });
    const parts = spendingLines(linked).filter((l) => l.statement_line_id === 9);
    expect(parts.map((l) => [l.purchase_on, l.category_slug, l.amount!.value, l.refund_part!.received_on])).toEqual([
      ["2026-03-05", "food", -30_000, "2026-08-15"],
      ["2026-03-20", "home", -15_000, "2026-08-15"],
      ["2026-04-02", "food", -5_000, "2026-08-15"],
    ]);
    expect(at(linked, 1).refunded).toEqual({ refunds: [{ received_on: "2026-08-15", amount: { value: 30_000, currency: "clp" } }], whole: false });
    // The ledger's view of the deposit is as it was.
    expect(at(linked, 9)).toMatchObject({ purchase_on: "2026-08-15", expense_month: "2026-08", amount: { value: -50_000, currency: "clp" } });
  });

  it("a card credit counts in the purchase's month, not on the day it reached the card", () => {
    const lines = [line(1, "2026-03-31", { amount_clp: 40_000 }), credit(9, "2026-04-10", 15_000)];
    expect(spending(run(lines, { 9: { 1: null } }))).toEqual({ "2026-03": 25_000 });
  });

  it("deals what the person said first, and the rest stays in the refund's own month and category", () => {
    const lines = [line(1, "2026-03-05", { amount_clp: 20_000 }), line(2, "2026-04-05", { amount_clp: 50_000 }), deposit(9, "2026-08-15", 60_000)];
    expect(spending(run(lines, { 9: { 2: 25_000 } }))).toEqual({ "2026-03": 20_000, "2026-04": 25_000, "2026-08": -35_000 });
    expect(spending(run(lines, { 9: { 1: null, 2: 25_000 } }))).toEqual({ "2026-04": 25_000, "2026-08": -15_000 });
    const rest = spendingLines(run(lines, { 9: { 2: 25_000 } })).find((l) => l.refund_part?.rest)!;
    expect(rest).toMatchObject({ category_slug: "home", expense_month: "2026-08", amount: { value: -35_000 } });
    expect(rest.category_from_purchase).toBeUndefined();
  });

  it("never pays a purchase back more than it cost, all its refunds together", () => {
    const lines = [line(1, "2026-03-05", { amount_clp: 20_000 }), deposit(8, "2026-05-15", 15_000), deposit(9, "2026-06-15", 15_000)];
    const linked = run(lines, { 8: { 1: null }, 9: { 1: null } });
    expect(spending(linked)).toEqual({ "2026-06": -10_000 });
    expect(at(linked, 1).refunded!.whole).toBe(true);
  });

  it("counts what the bank itself paid back before a person's link", () => {
    const paired = credit(8, "2026-04-01", 15_000, { refund_of: { line_id: 1, purchase_key: "x", purchase_date: "2026-03-05", merchant: "X" }, category_slug: "food" });
    const lines = [line(1, "2026-03-05", { amount_clp: 20_000 }), paired, deposit(9, "2026-06-15", 15_000)];
    expect(spending(run(lines, { 9: { 1: null } }))).toEqual({ "2026-03": 15_000, "2026-04": -15_000, "2026-06": -10_000 });
  });

  it("follows a purchase in cuotas: whole in its month in «Total», cuota by cuota in «Por cuota»", () => {
    const plan = { flow_id: 1001, installment_flag: 1, installment_purchase_id: 1, purchase_key: "installment:1" };
    const lines = [
      line(-1, "2026-03-05", { ...plan, amount_clp: 90_000, line_role: "installment_purchase_total" }),
      ...[1, 2, 3].map((n) =>
        line(-10 - n, `2026-0${3 + n}-25`, { ...plan, amount_clp: 30_000, line_role: "installment_cuota", nro_cuota_current: n, nro_cuota_total: 3 })
      ),
      deposit(9, "2026-08-15", 90_000),
    ];
    const full = run(lines, { 9: { 1: null } });
    expect([spending(full, "total"), spending(full, "split")]).toEqual([{}, {}]);
    const some = run(lines, { 9: { 1: 10_000 } });
    expect(spending(some, "total")).toEqual({ "2026-03": 80_000, "2026-08": -80_000 });
    expect(spending(some, "split")).toEqual({ "2026-04": 26_666, "2026-05": 26_667, "2026-06": 26_667, "2026-08": -80_000 });
  });

  it("reaches the cuotas not billed yet: the months so far keep the rest until those are billed", () => {
    const plan = { flow_id: 1001, installment_flag: 1, installment_purchase_id: 1, purchase_key: "installment:1" };
    const lines = [
      line(-1, "2026-11-05", { ...plan, amount_clp: 90_000, line_role: "installment_purchase_total" }),
      ...["2026-11", "2026-12", "2027-01"].map((month, i) =>
        line(-11 - i, `${month}-25`, { ...plan, amount_clp: 30_000, line_role: "installment_cuota", nro_cuota_current: i + 1, nro_cuota_total: 3 })
      ),
      deposit(9, "2026-12-15", 90_000),
    ];
    const full = run(lines, { 9: { 1: null } });
    expect([spending(full, "total"), spending(full, "split")]).toEqual([{}, {}]);
    const parts = at(full, 9).spending_lines!.filter((l) => l.gastos_scope === "split_only");
    expect(parts.map((l) => [l.expense_month, l.amount_clp])).toEqual([["2026-11", -30_000], ["2026-12", -30_000], ["2027-01", -30_000]]);
  });

  it("spreads over the pieces of a purchase, each in its category", () => {
    const lines = [
      line(1, "2026-03-05", { amount_clp: 20_000, piece_seq: 1, purchase_key: "line-pr:refund-placement-1#split1", category_slug: "home" }),
      line(1, "2026-03-05", { amount_clp: 30_000, pieces_remainder: true }),
      deposit(9, "2026-08-15", 10_000),
    ];
    const parts = spendingLines(run(lines, { 9: { 1: null } })).filter((l) => l.statement_line_id === 9);
    expect(parts.map((l) => [l.category_slug, l.amount!.value]).sort()).toEqual([["food", -6_000], ["home", -4_000]]);
  });

  it("pays back only what counts of a purchase whose rest is no spending of the person's", () => {
    const lines = [
      line(1, "2026-03-05", { amount_clp: 20_000, piece_seq: 1, purchase_key: "line-pr:refund-placement-1#split1", category_slug: "home" }),
      line(1, "2026-03-05", { amount_clp: 30_000, pieces_remainder: true, category_slug: "no_cuenta" }),
      deposit(9, "2026-08-15", 25_000),
    ];
    const linked = run(lines, { 9: { 1: null } });
    expect(spending(linked)).toEqual({ "2026-08": -5_000 });
    expect(at(linked, 9).refund_purchases!.map((p) => p.amount.value)).toEqual([20_000]);
  });

  it("counts a purchase filed outside spending like a lost one: the refund is back in its month, until it is filed back", () => {
    const story = (first: string, second: string) => [
      line(1, "2026-03-05", { amount_clp: 20_000, category_slug: first }),
      line(2, "2026-04-05", { amount_clp: 40_000, category_slug: second }),
      deposit(9, "2026-08-15", 30_000),
    ];
    const links: Links = { 9: { 1: 10_000, 2: 20_000 } };
    const one = run(story("no_cuenta", "food"), links);
    expect(spending(one)).toEqual({ "2026-04": 20_000, "2026-08": -10_000 });
    expect([at(one, 9).refund_link_broken, at(one, 9).refund_purchases!.length]).toEqual([true, 1]);
    const none = run(story("no_cuenta", "deposits"), links);
    expect(spending(none)).toEqual({ "2026-08": -30_000 });
    expect([at(none, 9).refund_link_broken, at(none, 9).refund_purchases]).toEqual([true, []]);
    const back = run(story("food", "food"), links);
    expect(spending(back)).toEqual({ "2026-03": 10_000, "2026-04": 20_000 });
    expect(at(back, 9).refund_link_broken).toBeUndefined();
  });

  it("counts no link of a refund filed outside spending: nothing moves, and another refund may take the purchase", () => {
    const story = (slug: string) => [
      line(1, "2026-03-05", { amount_clp: 40_000 }),
      credit(8, "2026-04-10", 15_000, { category_slug: slug }),
      deposit(9, "2026-08-15", 40_000),
    ];
    for (const said of [null, 5_000]) {
      const lines = run(story("no_cuenta"), { 8: { 1: said }, 9: { 1: null } });
      expect(spending(lines), String(said)).toEqual({});
      expect(at(lines, 8)).toMatchObject({ category_slug: "no_cuenta", refund_links_paused: true });
      expect([at(lines, 8).spending_lines, at(lines, 8).refund_purchases]).toEqual([undefined, undefined]);
      const back = run(story("food"), { 8: { 1: said }, 9: { 1: null } });
      expect(at(back, 8).refund_links_paused).toBeUndefined();
      expect(at(back, 8).refund_purchases!.map((p) => p.amount.value)).toEqual([said ?? 15_000]);
    }
  });

  it("nets a dollar purchase to zero in pesos and in dollars, whatever the rate did since", () => {
    const usd = (value: number, clp: number) => ({ amount_clp: clp, amount_usd: value, amount_usd_at_expense: value });
    const lines = [line(1, "2026-03-05", usd(100, 90_000)), credit(9, "2026-06-15", 0, usd(-100, -97_000))];
    const linked = run(lines, { 9: { 1: null } }, "usd");
    expect([spending(linked), spending(linked, "split", "usd")]).toEqual([{}, {}]);
    // A deposit in pesos for the same purchase.
    const pesos = run([lines[0]!, deposit(9, "2026-06-15", 45_000, { amount_usd_at_expense: -46 })], { 9: { 1: null } });
    expect([spending(pesos), spending(pesos, "split", "usd")]).toEqual([{ "2026-03": 45_000 }, { "2026-03": 50 }]);
  });

  it("leaves the refund in its month when its purchase is gone, another card's, or a mortgage payment", () => {
    const lines = [line(1, "2026-03-05", { amount_clp: 40_000, account_id: 43 }), credit(9, "2026-04-10", 15_000)];
    for (const links of [{ 9: { 77: null } }, { 9: { 1: null } }] as Links[]) {
      const linked = run(lines, links);
      expect(at(linked, 9).refund_link_broken).toBe(true);
      expect(spending(linked)).toEqual({ "2026-03": 40_000, "2026-04": -15_000 });
    }
    const cuota = { deposit_movement_id: 1, payment_clp: 40_000, amortization_clp: 30_000, carrying_clp: 10_000, depto_cuota: "7", depto_occurred_on: "2026-03-05", link_source: "auto" as const };
    const mortgage = run([line(1, "2026-03-05", { amount_clp: 40_000, expense_deposit_links: [cuota] }), credit(9, "2026-04-10", 5_000)], { 9: { 1: null } });
    expect(at(mortgage, 9)).toMatchObject({ refund_link_broken: true, refund_purchases: [] });
    expect(spending(mortgage)["2026-04"]).toBe(-5_000);
  });

  it("keeps the month and the value of what an additional cardholder paid back", () => {
    const lines = [
      line(1, "2026-03-05", { amount_clp: 40_000, category_slug: "additional_card", origin_card_last4: "0002", primary_card_last4: "0001" }),
      deposit(9, "2026-05-15", 30_000, { category_slug: "additional_card" }),
    ];
    expect(buildAdditionalCardsSummary(run(lines, { 9: { 1: 10_000 } }))).toEqual(buildAdditionalCardsSummary(run(lines, {})));
  });

  it("sends the parts as lines and nothing the server keeps to itself", () => {
    const linked = run([line(1, "2026-03-05", { amount_clp: 40_000 }), credit(9, "2026-04-10", 15_000)], { 9: { 1: null } });
    const whole = toWireExpenseLine(at(linked, 9), "clp");
    expect(whole).toMatchObject({ category_slug: "food", category_from_purchase: true, refund_purchases: [{ flow_id: 1001, amount: { value: 15_000, currency: "clp" } }] });
    for (const l of [whole, toWireExpenseLine(spendingLines(linked).find((x) => x.refund_part)!, "clp")]) {
      expect(l).not.toHaveProperty("spending_lines");
      expect(l).not.toHaveProperty("share_of");
    }
  });

  it("moves spending between months and never changes its sum, in either mode", () => {
    const purchases = fc.array(fc.record({ clp: fc.integer({ min: 1, max: 50_000 }), month: fc.integer({ min: 1, max: 6 }), cuotas: fc.integer({ min: 1, max: 4 }) }), { minLength: 1, maxLength: 4 });
    const refunds = fc.array(fc.record({ clp: fc.integer({ min: 1, max: 80_000 }), said: fc.array(fc.option(fc.integer({ min: 1, max: 30_000 })), { minLength: 4, maxLength: 4 }) }), { minLength: 1, maxLength: 3 });
    fc.assert(
      fc.property(purchases, refunds, (ps, rs) => {
        const lines: FlowCcExpenseLineRow[] = ps.flatMap((p, i) => {
          const day = `2026-0${p.month}-10`;
          if (p.cuotas === 1 || p.clp < p.cuotas) return [line(i + 1, day, { amount_clp: p.clp })];
          const plan = { flow_id: 1001 + i, installment_flag: 1, installment_purchase_id: i + 1, purchase_key: `installment:${i + 1}` };
          return [
            line(-1 - i, day, { ...plan, amount_clp: p.clp, line_role: "installment_purchase_total" as const }),
            ...dealCoins(p.clp, Array.from({ length: p.cuotas }, () => p.clp)).map((c, n) =>
              line(-100 * (i + 1) - n, `2026-0${p.month + 1 + (n % 3)}-25`, { ...plan, amount_clp: c, line_role: "installment_cuota" as const, nro_cuota_current: n + 1, nro_cuota_total: p.cuotas })
            ),
          ];
        });
        rs.forEach((r, i) => lines.push(deposit(50 + i, "2026-09-10", r.clp)));
        const links: Links = Object.fromEntries(rs.map((r, i) => [50 + i, Object.fromEntries(ps.map((_, k) => [k + 1, r.said[k] ?? null]))]));
        const linked = run(lines, links);
        for (const mode of ["total", "split"] as const) {
          const sum = (o: Record<string, number>) => Object.values(o).reduce((a, b) => a + b, 0);
          const after = Object.fromEntries(gastosMonthRows(linked, mode, "clp").map((m) => [m.period_month, m.gastos_mes]));
          expect(sum(after)).toBe(sum(spending(run(lines, {}), mode)));
          // No month a purchase is in goes below nothing.
          for (const [month, v] of Object.entries(after)) if (month !== "2026-09") expect(v).toBeGreaterThanOrEqual(0);
        }
      }),
      { numRuns: 200 }
    );
  });
});
