/** What the totals of a card with statements missing show: net worth, liabilities and cash marked, no false P/L, no false close. Invented card. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearAggregationCache } from "../cacheRegistry.js";
import { resolveMasterAccountIdForImportCardLast4 } from "../ccConsolidatedCards.js";
import { importCardStatements } from "../ccParsedStatementsApply.js";
import { getDashboardOverviewDaily } from "../dashboardOverviewDaily.js";
import { db } from "../db.js";
import { groupDailySeriesResponse } from "../groupDailySeriesResponse.js";
import { getGroupConsolidatedMonthlyPage } from "../groupConsolidatedTables.js";
import { monthlyPerfForAccountDisplay } from "../detalleDailyChainedPct.js";
import { historyGapsConditionKey } from "../historyGapCondition.js";
import { getDashboardValuationTimeseries, getGroupValuationTimeseries } from "../valuationTimeseries.js";
import { pickAllTimeHigh } from "../netWorthAllTimeHigh.js";
import { parsedStatements } from "../test/parsedStatementRecords.js";
import { deleteTempCardMaster } from "../test/tempCardMaster.js";

const LAST4 = "7742";
const card = () => resolveMasterAccountIdForImportCardLast4(LAST4)!;
const MONTHS = ["2025-10", "2025-11", "2025-12", "2026-01", "2026-02", "2026-03"];

function bill(month: string, n: number) {
  const dmy = (ym: string) => `22/${ym.slice(5)}/${ym.slice(0, 4)}`;
  const before = n === 1 ? "2025-09" : MONTHS[n - 2]!;
  const id = `vitest-card-debt|${month}`;
  return parsedStatements([
    {
      card_group: "A", source_pdf: `${month}-22 estado de cuenta tarjeta ${LAST4}.pdf`, statement_date: dmy(month), period_from: dmy(before),
      period_to: dmy(month), card_last4: LAST4, card_product: "MASTER", parser_layout: "wide_master_simple", transaction_date: "15/10/2025",
      merchant: "VITEST CARD DEBT", dedupe_key: id, canonical_row_id: id, currency: "clp", amount_clp: "40000",
      statement_monto_facturado: "40000", statement_deuda_total: "40000",
      installment_flag: "true", nro_cuota_current: String(n), nro_cuota_total: "8", valor_cuota_mensual_clp: "40000", monto_total_a_pagar_clp: "320000",
    },
  ])[0]!;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-06-03T15:00:00Z") });
  clearAggregationCache();
});
afterEach(() => {
  const id = resolveMasterAccountIdForImportCardLast4(LAST4);
  if (id != null) {
    for (const table of ["app_messages", "condition_facts"]) db.prepare(`DELETE FROM ${table} WHERE condition_key = ?`).run(historyGapsConditionKey(id));
    deleteTempCardMaster(id);
  }
  vi.useRealTimers();
  clearAggregationCache();
});

/** The bills of 2026-01 and 2026-02 missing: not known 2025-12-23 to 2026-02-21. */
const GAP = { from: "2025-12-23", to: "2026-02-21" };
function importWithGap(): void {
  db.transaction(() => importCardStatements([bill("2025-10", 1), bill("2025-11", 2), bill("2025-12", 3), bill("2026-03", 6)]))();
  clearAggregationCache();
}

it("marks net worth, liabilities, cash and the cards by day and by month, and nothing without a gap", () => {
  const spans = () => [
    getDashboardOverviewDaily("clp", 600).card_debt_gaps,
    getDashboardValuationTimeseries("clp").overview.card_debt_gaps,
    ...["liabilities", "cash_eqs", "credit_cards"].flatMap((slug) => [
      groupDailySeriesResponse(slug, "clp", 600, false)?.card_debt_gaps,
      getGroupValuationTimeseries(slug, "clp").accounts_in_group.card_debt_gaps,
    ]),
    groupDailySeriesResponse("brokerage", "clp", 600, false)?.card_debt_gaps,
  ];
  const before = spans();
  expect(before.every((s) => s === undefined)).toBe(true);
  importWithGap();
  expect(spans()).toEqual([...Array(8).fill([GAP]), undefined]);
  // Whichever block the page draws, its buckets included.
  const drawn = ["liabilities", "cash_eqs", "credit_cards"].flatMap((slug) => {
    const ts = getGroupValuationTimeseries(slug, "clp", undefined, { groupedBlocks: true });
    return [ts.liab_grouped_block, ts.nav_grouped_blocks?.grouped, ts.nav_grouped_blocks?.ungrouped].filter((b) => b != null);
  });
  expect(drawn.length).toBeGreaterThan(1);
  for (const block of drawn) expect(block).toMatchObject({ card_debt_gaps: [GAP] });
});

it("reads no profit or loss where the debt leaves and returns, in every total that counts the card", () => {
  const edges = ["2025-12-22", GAP.from, GAP.to, "2026-02-22"];
  const SLUGS = ["net_worth", "liabilities", "cash_eqs", "credit_cards"];
  const inDays = (slug: string) => {
    const points = groupDailySeriesResponse(slug, "clp", 600, false)!.points;
    return edges.map((d) => {
      const p = points.find((x) => x.as_of_date === d);
      if (p?.value == null) throw new Error(`${slug}: no value on ${d}`);
      return { value: p.value, pl: p.pl };
    });
  };
  const rows = (slug: string) => getGroupConsolidatedMonthlyPage(slug, "clp", "month", 1, 500).rows;
  const inMonths = (slug: string) =>
    ["2025-12", "2026-01", "2026-02", "2026-03"].map((m) => {
      const row = rows(slug).find((r) => r.as_of_date.startsWith(m));
      if (row == null) throw new Error(`${slug}: no row of ${m}`);
      return row.nominal_pl;
    });
  const read = () => new Map(SLUGS.map((slug) => [slug, { days: inDays(slug), months: inMonths(slug) }] as const));
  const before = read();
  importWithGap();
  for (const [slug, now] of read()) {
    const was = before.get(slug)!;
    // The card is in the total on both sides of the gap and out of it inside: the edges test something.
    expect(now.days.map((d, i) => Math.abs(d.value - was.days[i]!.value) > 1), slug).toEqual([true, false, false, true]);
    now.days.forEach((d, i) => expect(Math.abs((d.pl ?? 0) - (was.days[i]!.pl ?? 0)), `${slug} ${edges[i]}`).toBeLessThan(1));
    now.months.forEach((v, i) => expect(Math.abs((v ?? 0) - (was.months[i] ?? 0)), `${slug} month ${i}`).toBeLessThan(1));
  }
  for (const slug of ["net_worth", "liabilities"]) {
    const marked = rows(slug).filter((r) => r.card_debt != null).map((r) => [r.as_of_date, r.card_debt]);
    expect(marked, slug).toEqual([["2026-01-31", "partial"], ["2025-12-31", "partial"]]);
  }
});

it("gives a year that ends in the gap no close, and no all-time high in it", () => {
  importWithGap();
  const { monthly, yearly } = monthlyPerfForAccountDisplay(card(), "clp")!;
  expect(monthly.some((r) => r.as_of_date.startsWith("2025-12"))).toBe(false);
  expect(yearly.map((r) => [r.as_of_date.slice(0, 4), r.card_debt])).toContainEqual(["2025", "unknown"]);
  expect(yearly.find((r) => r.as_of_date.startsWith("2026"))).not.toHaveProperty("card_debt");
  expect(
    pickAllTimeHigh([{ as_of_date: "2025-12-01", value: 5 }, { as_of_date: "2026-01-10", value: 9 }], [GAP])
  ).toEqual({ as_of_date: "2025-12-01", value: 5 });
});
