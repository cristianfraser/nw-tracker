/** Linking a deposit to the purchases it pays back, through the stored rows. Synthetic accounts, each case rolled back. */
import { describe, expect, it } from "vitest";
import { clearAggregationCache } from "./cacheRegistry.js";
import { listForeignCheckingAccountIds } from "./checkingCartolaLoaders.js";
import { createCcExpenseBigGroup, setCcExpensePurchaseBigGroup } from "./ccExpenseBigGroups.js";
import { linkRefund, refundCandidatesResponse, unlinkRefund, type RefundLineRef } from "./cardRefundLinkWrites.js";
import { markCheckingExpenseRefund, unmarkCheckingExpenseRefund } from "./checkingExpenseRefunds.js";
import { db } from "./db.js";
import { assignFlowExpenseLineCategory } from "./expenseAssignmentWrites.js";
import { toMinorIn } from "./displayUnits.js";
import { cachedFlowsExpenseLinesList } from "./flowsExpenseLineLists.js";
import { gastosMonthRows } from "./flowsExpensesGastos.js";
import { cachedFlowsExpenseLines } from "./flowsMortgageCarrying.js";
import { cachedExpensesSpentLines, cachedExpensesSpentPayload } from "./flowsExpensesSpent.js";
import { buildFlowsOverviewPayload } from "./flowsOverview.js";
import { APP_EVIDENCE } from "./flows/movementEvidence.js";
import { movementFlowId } from "./flows/flowIdentity.js";
import { rolledBack } from "./ingestReceiver.js";
import { insertMovement } from "./movementWrites.js";
import { stateListingFactsOfFixtures } from "./test/dailyListingFacts.js";
import { overrideFxDaily } from "./test/fxDailyFixture.js";

let seq = 0;
const world = (fn: (bank: number) => void) => () => {
  try {
    rolledBack(() => {
      clearAggregationCache();
      const key = `import:panel|vitest-refund-writes-${++seq}`;
      const group = db.prepare(`SELECT id FROM asset_groups WHERE slug = 'cash_eqs__cuenta_corriente'`).pluck().get();
      fn(Number(db.prepare(`INSERT INTO accounts (asset_group_id, name, notes, import_key) VALUES (?, ?, ?, ?)`).run(group, `vitest-refund-writes-${seq}`, key, key).lastInsertRowid));
    });
  } finally {
    clearAggregationCache();
  }
};
function row(bank: number, amount: number, day: string, text: string): number {
  const note = `import:cartola|${day.slice(0, 7)}|Principal|${text}|on:${day}|amt:${amount}|idx:${++seq}`;
  const id = insertMovement({ accountId: bank, amount, currency: "clp", occurredOn: day, note, evidence: APP_EVIDENCE });
  stateListingFactsOfFixtures();
  return id;
}
/** Every part a page lists says what the refund pays back and lets a person undo it. */
const undoable = (l: { refund_purchases?: unknown[]; can_link_refund?: boolean }) => [l.refund_purchases?.length, l.can_link_refund];
const SPENT = { unit: "clp", mode: "split", level: "category", excludedBigGroups: new Set<string>(), includePreTax: false } as const;
const overview = () => {
  clearAggregationCache();
  return Object.fromEntries(buildFlowsOverviewPayload("clp", "split", 0).months.map((m) => [m.period_month, m]));
};
const slugs = () => db.prepare(`SELECT slug FROM cc_expense_categories WHERE parent_id IS NULL AND slug NOT IN ('unclassified', 'deposits', 'no_cuenta', 'checking_internal_transfer', 'additional_card') ORDER BY id LIMIT 2`).pluck().all() as [string, string];
const links = () => db.prepare(`SELECT COUNT(*) FROM card_refund_links`).pluck().get();

/** Two purchases of 60.000 and 30.000 in March and April 2024 and 45.000 back in August. */
function story(bank: number) {
  const [a, b] = [row(bank, -60_000, "2024-03-05", "Vitest Ferreteria Ñandu"), row(bank, -30_000, "2024-04-10", "Vitest Muebles")];
  const back = row(bank, 45_000, "2024-08-15", "Vitest devolucion");
  const [first, second] = slugs();
  assignFlowExpenseLineCategory({ source: "checking", lineId: a, categorySlug: first, unique: true });
  markCheckingExpenseRefund(back, second);
  clearAggregationCache();
  const ref: RefundLineRef = { source: "checking", accountId: bank, lineId: back };
  return { a: movementFlowId(a), b: movementFlowId(b), back, ref, first, second };
}

describe("a deposit linked to the purchases it pays back", () => {
  it("lowers their months on the overview and the Expenses page, moves nothing else, and an undo restores it all", world((bank) => {
    const { a, b, back, ref, first } = story(bank);
    const before = overview();
    linkRefund(ref, [{ flow_id: a, amount: null }, { flow_id: b, amount: null }]);
    const after = overview();
    const moved = (field: "expenses" | "savings" | "refunds_moved") =>
      ["2024-03", "2024-04", "2024-08"].map((m) => Math.round(after[m]![field] - before[m]![field]));
    expect(moved("expenses")).toEqual([-30_000, -15_000, 45_000]);
    expect(moved("refunds_moved")).toEqual([-30_000, -15_000, 45_000]);
    for (const [month, was] of Object.entries(before)) {
      for (const k of ["income", "deposits", "card_spent", "card_net", "cash_change", "cash_unexplained", "pl", "net_worth_change"] as const) {
        expect(after[month]![k], `${month} ${k}`).toBeCloseTo(was[k], 0);
      }
    }
    const march = cachedExpensesSpentLines(SPENT, { month: "2024-03", day: null, category: first });
    const part = march.days.find((d) => d.day === "2024-03-05")!.lines.find((l) => l.refund_part)!;
    expect(part).toMatchObject({ amount: { value: -30_000 }, category_from_purchase: true, refund_part: { received_on: "2024-08-15", whole: { value: 45_000, currency: "clp" } } });
    expect(march.days.flatMap((d) => d.lines).find((l) => l.flow_id === a)!.refunded).toEqual({ refunds: [{ received_on: "2024-08-15", amount: { value: 30_000, currency: "clp" } }], whole: false });

    expect(undoable(part)).toEqual([2, true]);

    unlinkRefund(ref);
    expect(overview()).toEqual(before);
    expect(db.prepare(`SELECT c.slug FROM flow_refunds r JOIN cc_expense_categories c ON c.id = r.category_id WHERE r.flow_id = ?`).pluck().get(movementFlowId(back))).toBe(slugs()[1]);
  }));

  it.each(["split", "total"] as const)("every page gives the same months, and its big group the same total («%s»)", (mode) => world((bank) => {
    const { a, b, ref } = story(bank);
    const group = createCcExpenseBigGroup("vitest refund writes");
    const keyOf = (flow: number) => cachedFlowsExpenseLines().find((l) => l.flow_id === flow)!.purchase_key;
    for (const flow of [a, b]) setCcExpensePurchaseBigGroup({ purchaseKey: keyOf(flow), groupSlug: group.slug });
    linkRefund(ref, [{ flow_id: a, amount: 30_000 }, { flow_id: b, amount: 10_000 }]);
    clearAggregationCache();
    const opts = { ...SPENT, mode, includePreTax: true };
    const months = buildFlowsOverviewPayload("clp", mode, 0).months;
    const gastos = new Map(gastosMonthRows(cachedFlowsExpenseLines(), mode, "clp").map((m) => [m.period_month, m.gastos_mes]));
    for (const month of ["2024-03", "2024-04", "2024-08"]) {
      const total = months.find((m) => m.period_month === month)!.expenses;
      const page = cachedExpensesSpentLines(opts, { month, day: null, category: null });
      expect([gastos.get(month), page.days.reduce((sum, d) => sum + d.total, 0)], month).toEqual([total, total]);
    }
    const usage = cachedExpensesSpentPayload(opts, "total").big_group_usage.find((g) => g.slug === group.slug)!;
    expect(usage.total).toBe(50_000);
    const listed = cachedFlowsExpenseLinesList("clp", { kind: "big_group", slug: group.slug, include_pre_tax: true });
    expect(listed.lines.reduce((sum, l) => sum + l.amount.value, 0)).toBe(50_000);
    // The rest of the refund stays in its month, out of the group, and is as undoable as the parts.
    const rest = cachedExpensesSpentLines(opts, { month: "2024-08", day: null, category: null }).days.flatMap((d) => d.lines).find((l) => l.refund_part?.rest)!;
    expect([rest.amount.value, rest.big_group_slug, ...undoable(rest)]).toEqual([-5_000, null, 2, true]);
  })());

  it("counts by day what it counts by month", world((bank) => {
    const { a, ref } = story(bank);
    linkRefund(ref, [{ flow_id: a, amount: 20_000 }]);
    clearAggregationCache();
    const days = Object.fromEntries(buildFlowsOverviewPayload("clp", "split", 0).days!.map((d) => [d.as_of_date, d]));
    expect([days["2024-03-05"]!.refunds_moved, days["2024-08-15"]!.refunds_moved]).toEqual([-20_000, 20_000]);
    expect(cachedExpensesSpentPayload(SPENT, "total").day_strip.find((d) => d.day === "2024-03-05")!.total).toBe(days["2024-03-05"]!.expenses);
  }));

  it("refuses a part beyond the refund or the purchase, a purchase twice, and one it does not list", world((bank) => {
    const { a, b, ref } = story(bank);
    const refused = (purchases: { flow_id: number; amount: number | null }[], why: RegExp) => expect(() => linkRefund(ref, purchases)).toThrow(why);
    refused([{ flow_id: a, amount: 45_001 }], /more than the refund/);
    refused([{ flow_id: b, amount: 30_001 }], /does not fit/);
    refused([{ flow_id: a, amount: 45_000 }, { flow_id: b, amount: null }], /does not fit/);
    refused([{ flow_id: a, amount: 0.5 }], /whole amount/);
    refused([{ flow_id: a, amount: 1 }, { flow_id: a, amount: 2 }], /twice/);
    const late = movementFlowId(row(bank, -90_000, "2024-08-16", "Vitest after"));
    clearAggregationCache();
    refused([{ flow_id: late, amount: null }], /not a purchase/);
    expect(links()).toBe(0);
  }));

  it("leaves to a second refund only what the first did not pay back", world((bank) => {
    const { b, ref } = story(bank);
    linkRefund(ref, [{ flow_id: b, amount: 25_000 }]);
    const again = row(bank, 10_000, "2024-09-01", "Vitest otra devolucion");
    markCheckingExpenseRefund(again);
    clearAggregationCache();
    const other: RefundLineRef = { ...ref, lineId: again };
    expect(refundCandidatesResponse(other, "clp", "muebles").candidates.map((c) => c.refundable.value)).toEqual([5_000]);
    expect(() => linkRefund(other, [{ flow_id: b, amount: 5_001 }])).toThrow(/does not fit/);
    linkRefund(other, [{ flow_id: b, amount: null }]);
    clearAggregationCache();
    expect(refundCandidatesResponse(other, "clp", "").linked.map((l) => [l.part.value, l.stated])).toEqual([[5_000, undefined]]);
  }));

  it("lists a year of purchases and finds any by name, amount or day", world((bank) => {
    const { a, b, ref } = story(bank);
    const old = movementFlowId(row(bank, -77_000, "2023-01-05", "Vitest antigua"));
    clearAggregationCache();
    const found = (q: string) => refundCandidatesResponse(ref, "clp", q).candidates.map((c) => c.flow_id).filter((f) => [a, b, old].includes(f));
    expect(found("")).toEqual([b, a]);
    expect(found("vitest nandu")).toEqual([a]);
    expect(found("77.000")).toEqual([old]);
    expect(found("2024-04")).toEqual([b]);
  }));

  it("finds a purchase by an amount with its cents as the list prints them", world((bank) => {
    const { ref } = story(bank);
    overrideFxDaily([["2024-05-05", 950], ["2024-05-06", 950]]);
    const insert = db.prepare(`INSERT INTO movements (account_id, amount_minor, currency, occurred_on, note, flow_kind) VALUES (?, ?, 'usd', ?, ?, ?)`);
    const dollars = (usd: number, day: string, text: string, kind: string) =>
      insert.run(listForeignCheckingAccountIds()[0], toMinorIn(Math.abs(usd), "usd"), day, `import:cartola|2024-05|Austin|${text}|doc:vitest-cents|on:${day}|amt:${Math.round(usd * 100)}|idx:${++seq}`, kind);
    dollars(2_000, "2024-05-05", "VITEST CENTS IN", "fx_purchase");
    dollars(-1_045.5, "2024-05-06", "VITEST CENTS SHOP", "withdrawal");
    stateListingFactsOfFixtures();
    clearAggregationCache();
    const found = (q: string) => refundCandidatesResponse(ref, "clp", `cents ${q}`).candidates.map((c) => c.amount.value);
    for (const typed of ["1.045,50", "1,045.50", "1045,5"]) expect(found(typed), typed).toEqual([1_045.5]);
  }));

  // Builds the whole overview seven times: seconds on an idle machine, past the default limit on a loaded one.
  it.each([null, 10_000])("moves neither cash nor net worth when the purchase or the refund is filed «no cuenta» (part %s)", (amount) => world((bank) => {
    const { a, back, ref, first, second } = story(bank);
    const file = (lineId: number, categorySlug: string) => {
      assignFlowExpenseLineCategory({ source: "checking", lineId, categorySlug, unique: true });
      clearAggregationCache();
    };
    const purchase = Number(db.prepare(`SELECT id FROM movements WHERE flow_id = ?`).pluck().get(a));
    const refund = () => cachedFlowsExpenseLines().find((l) => l.source === "checking" && l.statement_line_id === back)!;
    const linkedAndNot = () => {
      const stored = db.prepare(`SELECT * FROM card_refund_links`).all() as Record<string, unknown>[];
      const linked = overview();
      db.prepare(`DELETE FROM card_refund_links`).run();
      const unlinked = overview();
      for (const r of stored) db.prepare(`INSERT INTO card_refund_links (flow_id, purchase_flow_id, amount_minor, currency, created_at) VALUES (@flow_id, @purchase_flow_id, @amount_minor, @currency, @created_at)`).run(r);
      clearAggregationCache();
      return [linked, unlinked];
    };
    linkRefund(ref, [{ flow_id: a, amount }]);
    const before = overview();

    file(purchase, "no_cuenta");
    expect(refund().refund_link_broken).toBe(true);
    let [linked, unlinked] = linkedAndNot();
    expect(linked).toEqual(unlinked);
    file(purchase, first);
    expect(overview()).toEqual(before);

    file(back, "no_cuenta");
    expect(refund()).toMatchObject({ refund_links_paused: true, can_link_refund: true });
    [linked, unlinked] = linkedAndNot();
    expect(linked).toEqual(unlinked);
    const refused = expect.objectContaining({ status: 409, fields: { code: "refund_not_spending" } });
    expect(() => linkRefund(ref, [{ flow_id: a, amount }])).toThrow(refused);
    expect(() => refundCandidatesResponse(ref, "clp", "")).toThrow(refused);
    file(back, second);
    expect(overview()).toEqual(before);
    file(back, "no_cuenta");
    unlinkRefund(ref);
    expect(links()).toBe(0);
  })(), 120_000);

  it("names no purchase once the deposit is no refund", world((bank) => {
    const { a, back, ref } = story(bank);
    linkRefund(ref, [{ flow_id: a, amount: null }]);
    unmarkCheckingExpenseRefund(back);
    expect(links()).toBe(0);
  }));
});
