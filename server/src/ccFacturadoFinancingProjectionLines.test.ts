import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  applyCcFacturadoFinancingProjection,
  statementFacturadoInFrameForBillingMonth,
} from "./ccFacturadoFinancingProjectionLines.js";
import { db } from "./db.js";
import { convertCurrency } from "./rates.js";
import { getVitestSantanderCcMasterAccountId } from "./test/vitestDbSeed.js";
import { aggregateGastosFromLines as aggregateFinishedLines } from "./flowsExpensesGastos.js";
import { withLineMoney } from "./lineMoney.js";
import type { FlowCcExpenseLineRow } from "./flowsExpenses.js";
import type { CcFacturadoFinancingLink } from "./ccFacturadoFinancingLinksDb.js";
import { createTempCardMaster, deleteTempCardMaster } from "./test/tempCardMaster.js";

// The financed card and the card whose cuotas finance it: peso card masters of the file's own.
let FINANCED = 0;
let FINANCING = 0;
// Two dollar cards (the `atlantic` test issuer bills in dollars): a link in their frame.
let USD_FINANCED = 0;
let USD_FINANCING = 0;
beforeAll(() => {
  FINANCED = createTempCardMaster({ issuer: "santander", last4: "9606", key: "vitest-facturado-financing-financed" });
  FINANCING = createTempCardMaster({ issuer: "bci", last4: "9607", key: "vitest-facturado-financing-financing" });
  USD_FINANCED = createTempCardMaster({ issuer: "atlantic", last4: "9608", key: "vitest-facturado-financing-usd-financed" });
  USD_FINANCING = createTempCardMaster({ issuer: "atlantic", last4: "9609", key: "vitest-facturado-financing-usd-financing" });
});
afterAll(() => {
  deleteTempCardMaster(FINANCED);
  deleteTempCardMaster(FINANCING);
  deleteTempCardMaster(USD_FINANCED);
  deleteTempCardMaster(USD_FINANCING);
});

// The gastos views read finished lines: the projection's output goes through «line money» first.
const aggregateGastosFromLines = (
  lines: FlowCcExpenseLineRow[],
  ...rest: Parameters<typeof aggregateFinishedLines> extends [unknown, ...infer R] ? R : never
) => aggregateFinishedLines(withLineMoney(lines), ...rest);

function ccLine(partial: Partial<FlowCcExpenseLineRow>): FlowCcExpenseLineRow {
  return {
    source: "cc",
    statement_line_id: 1,
    account_id: FINANCED,
    expense_month: "2026-06",
    billing_month: "2026-06",
    purchase_month: "2026-06",
    line_role: "purchase",
    occurred_on: "2026-06-15",
    purchase_on: "2026-06-15",
    statement_date: "15/06/2026",
    amount_clp: 10_000,
    amount_usd: null,
    amount_usd_at_expense: null,
    merchant: "TEST",
    merchant_key: "TEST",
    installment_flag: 0,
    nro_cuota_current: null,
    nro_cuota_total: null,
    category_slug: "unclassified",
    category_unique: false,
    purchase_key: "line-pr:1",
    purchase_notes: "",
    big_group_slug: null,
    origin_label: "Lider",
    origin: { kind: "card", account_name: null, card_last4: null, additional: false },
    origin_card_last4: null,
    primary_card_last4: null,
    ...partial,
  };
}

/** Financing cuota line for a Santander installment purchase. */
function cuota(
  purchaseKey: string,
  billingMonth: string,
  cuotaCurrent: number,
  amount: number
): FlowCcExpenseLineRow {
  return ccLine({
    account_id: FINANCING,
    line_role: "installment_cuota",
    installment_flag: 1,
    nro_cuota_current: cuotaCurrent,
    nro_cuota_total: 3,
    billing_month: billingMonth,
    expense_month: billingMonth,
    purchase_month: "2026-06",
    amount_clp: amount,
    merchant: "EXPRESS PLAZA L",
    merchant_key: "EXPRESS PLAZA L",
    purchase_key: purchaseKey,
    category_slug: "no_cuenta",
    origin_label: "Santander",
    origin: { kind: "card", account_name: null, card_last4: null, additional: false },
  });
}

const MONTHS = ["2026-07", "2026-08", "2026-09"];

/** June Lider facturado (L1 supermarket + L2 restaurants) paid via two 3-cuota Santander purchases. */
function buildScenario(): { lines: FlowCcExpenseLineRow[]; links: CcFacturadoFinancingLink[] } {
  const L1 = 1_200_000;
  const L2 = 1_267_034;
  const lines: FlowCcExpenseLineRow[] = [
    ccLine({ statement_line_id: 11, amount_clp: L1, category_slug: "supermarket", purchase_key: "line-pr:11" }),
    ccLine({ statement_line_id: 12, amount_clp: L2, category_slug: "restaurants", purchase_key: "line-pr:12" }),
  ];
  // Payment A: 3 × 4xx.xxx = 1.xxx.xxx ; Payment B: 3 × 4xx.xxx = 1.xxx.xxx ; T = 2.550.000.
  MONTHS.forEach((m, i) => {
    lines.push(cuota("instA", m, i + 1, 420_000));
    lines.push(cuota("instB", m, i + 1, 430_000));
  });
  const links: CcFacturadoFinancingLink[] = [
    {
      id: 1,
      financed_account_id: FINANCED,
      financed_billing_month: "2026-06",
      financing: [
        { account_id: FINANCING, purchase_key: "instA" },
        { account_id: FINANCING, purchase_key: "instB" },
      ],
    },
  ];
  return { lines, links };
}

const F = 1_200_000 + 1_267_034; // 2.xxx.xxx
const T = 3 * 420_000 + 3 * 430_000; // 2.xxx.xxx
const GAP = T - F; // 8x.xxx
/** The financed month's closed statement: its facturado is exactly the two financed lines. */
const FACTURADO = () => F;
const CATS = ["supermarket", "restaurants", "bills"];

function monthGastos(rows: { period_month: string; gastos_mes: number }[], m: string): number {
  return rows.find((r) => r.period_month === m)?.gastos_mes ?? 0;
}

describe("ccFacturadoFinancingProjection", () => {
  it("tags financed as total_only and financing as excluded", () => {
    const { lines, links } = buildScenario();
    const out = applyCcFacturadoFinancingProjection(lines, links, FACTURADO);
    const financed = out.filter((l) => l.statement_line_id === 11 || l.statement_line_id === 12);
    expect(financed.every((l) => l.gastos_scope === "total_only")).toBe(true);
    const financing = out.filter((l) => l.purchase_key === "instA" || l.purchase_key === "instB");
    expect(financing.length).toBe(6);
    expect(financing.every((l) => l.gastos_scope === "excluded")).toBe(true);
  });

  it("emits split_only projected lines: L_i/n per month + gap bills, summing to T", () => {
    const { lines, links } = buildScenario();
    const out = applyCcFacturadoFinancingProjection(lines, links, FACTURADO);
    const projected = out.filter((l) => l.gastos_scope === "split_only");
    // 2 expenses × 3 months + gap × 3 months
    expect(projected.length).toBe(9);
    const byCat = (slug: string) =>
      projected.filter((l) => l.category_slug === slug).reduce((s, l) => s + l.amount_clp, 0);
    // Face value preserved per expense; gap captured as bills.
    expect(byCat("supermarket")).toBe(1_200_000);
    expect(byCat("restaurants")).toBe(1_267_034);
    expect(byCat("bills")).toBe(GAP);
    expect(projected.reduce((s, l) => s + l.amount_clp, 0)).toBe(T);
    // All dated in the cuota months as installment cuotas.
    expect(projected.every((l) => MONTHS.includes(l.billing_month))).toBe(true);
    expect(projected.every((l) => l.line_role === "installment_cuota")).toBe(true);
  });

  it("projected slices anchor category edits to their source line; gap lines have no anchor", () => {
    const { lines, links } = buildScenario();
    lines[1] = ccLine({
      statement_line_id: 12,
      amount_clp: 1_267_034,
      category_slug: "restaurants",
      category_unique: true,
      purchase_key: "line-pr:12",
    });
    const out = applyCcFacturadoFinancingProjection(lines, links, FACTURADO);
    const projected = out.filter((l) => l.gastos_scope === "split_only");

    const slicesOf = (sourceLineId: number) =>
      projected.filter((l) => l.category_statement_line_id === sourceLineId);
    expect(slicesOf(11).length).toBe(3);
    expect(slicesOf(11).every((l) => l.category_unique === false)).toBe(true);
    expect(slicesOf(12).length).toBe(3);
    expect(slicesOf(12).every((l) => l.category_unique === true)).toBe(true);

    const gapLines = projected.filter((l) => l.purchase_key.startsWith("financing-proj-gap:"));
    expect(gapLines.length).toBe(3);
    expect(gapLines.every((l) => l.category_statement_line_id == null)).toBe(true);
  });

  it("projected slices carry the source amount as their plan-style total; gap lines none", () => {
    const { lines, links } = buildScenario();
    const out = applyCcFacturadoFinancingProjection(lines, links, FACTURADO);
    const projected = out.filter((l) => l.gastos_scope === "split_only");
    const slicesOf = (sourceLineId: number) =>
      projected.filter((l) => l.category_statement_line_id === sourceLineId);
    expect(slicesOf(11).length).toBe(3);
    expect(slicesOf(11).every((l) => l.installment_total_clp === 1_200_000)).toBe(true);
    expect(slicesOf(12).every((l) => l.installment_total_clp === 1_267_034)).toBe(true);
    const gapLines = projected.filter((l) => l.purchase_key.startsWith("financing-proj-gap:"));
    expect(gapLines.length).toBe(3);
    expect(gapLines.every((l) => l.installment_total_clp == null)).toBe(true);
  });

  it("projected slices are billed by the financing card, each under its own financed card", () => {
    const { lines, links } = buildScenario();
    const projected = applyCcFacturadoFinancingProjection(lines, links, FACTURADO).filter(
      (l) => l.gastos_scope === "split_only" && l.line_role === "installment_cuota"
    );
    expect(projected.length).toBeGreaterThan(0);
    expect(projected.every((l) => l.account_id === FINANCED && l.billing_account_id === FINANCING)).toBe(true);
  });

  it("total mode: facturado in June, financing suppressed", () => {
    const { lines, links } = buildScenario();
    const out = applyCcFacturadoFinancingProjection(lines, links, FACTURADO);
    const { by_month } = aggregateGastosFromLines(out, CATS, "total");
    expect(monthGastos(by_month, "2026-06")).toBe(F);
    for (const m of MONTHS) expect(monthGastos(by_month, m)).toBe(0);
  });

  it("cuotas mode: facturado spread across cuota months, June empty, total = T", () => {
    const { lines, links } = buildScenario();
    const out = applyCcFacturadoFinancingProjection(lines, links, FACTURADO);
    const { by_month } = aggregateGastosFromLines(out, CATS, "split");
    expect(monthGastos(by_month, "2026-06")).toBe(0);
    const spread = MONTHS.map((m) => monthGastos(by_month, m));
    expect(spread.reduce((s, v) => s + v, 0)).toBe(T);
    // Equal cuotas → each month equals that month's Santander payment (420k+430k = 850k).
    for (const v of spread) expect(v).toBe(850_000);
  });

  it("mortgage line in the facturado keeps its carrying/amortization split across cuotas", () => {
    // June facturado: hipotecario line (1.xxx.xxx = 2xx.xxx carrying + 1.500.000 amortization)
    // + supermarket 767.034. Financed by the same two 3-cuota Santander purchases (T = 2.xxx.xxx).
    const MORT = 1_700_000;
    const CARRY = 200_000;
    const AMORT = 1_500_000;
    const SUPER = 767_034;
    const lines: FlowCcExpenseLineRow[] = [
      ccLine({
        statement_line_id: 21,
        amount_clp: MORT,
        category_slug: "bills",
        purchase_key: "line-pr:21",
        merchant: "RECAUDACION HIPOTECARIO",
        expense_deposit_links: [
          {
            deposit_movement_id: 1,
            payment_clp: MORT,
            amortization_clp: AMORT,
            carrying_clp: CARRY,
            depto_cuota: "2026-06",
            depto_occurred_on: "2026-06-05",
            link_source: "manual",
          },
        ],
      }),
      ccLine({ statement_line_id: 22, amount_clp: SUPER, category_slug: "supermarket", purchase_key: "line-pr:22" }),
    ];
    MONTHS.forEach((m, i) => {
      lines.push(cuota("instA", m, i + 1, 420_000));
      lines.push(cuota("instB", m, i + 1, 430_000));
    });
    const links: CcFacturadoFinancingLink[] = [
      {
        id: 7,
        financed_account_id: FINANCED,
        financed_billing_month: "2026-06",
        financing: [
          { account_id: FINANCING, purchase_key: "instA" },
          { account_id: FINANCING, purchase_key: "instB" },
        ],
      },
    ];

    const out = applyCcFacturadoFinancingProjection(lines, links, FACTURADO);
    const projected = out.filter((l) => l.gastos_scope === "split_only");
    const mortgageProj = projected.filter((l) => l.expense_deposit_links != null);
    expect(mortgageProj.length).toBe(3);
    const sum = (arr: number[]) => arr.reduce((s, v) => s + v, 0);
    expect(sum(mortgageProj.map((l) => l.expense_deposit_links![0]!.carrying_clp))).toBe(CARRY);
    expect(sum(mortgageProj.map((l) => l.expense_deposit_links![0]!.amortization_clp))).toBe(AMORT);

    // Cuotas mode: gastos = carrying + gap + supermarket (amortization principal is offset out).
    const gapCuotas = 3 * 420_000 + 3 * 430_000 - (MORT + SUPER);
    const split = aggregateGastosFromLines(out, CATS, "split");
    const splitTotal = MONTHS.reduce((s, m) => s + monthGastos(split.by_month, m), 0);
    expect(splitTotal).toBe(CARRY + gapCuotas + SUPER);

    // Total mode: June gastos = carrying + supermarket (mortgage line's own split; no gap).
    const total = aggregateGastosFromLines(out, CATS, "total");
    expect(monthGastos(total.by_month, "2026-06")).toBe(CARRY + SUPER);

    // Partly paid outright: the mortgage parts keep their split, part in June and part in cuotas.
    const partial: CcFacturadoFinancingLink[] = [
      { ...links[0]!, financing: [{ account_id: FINANCING, purchase_key: "instA" }], charges: [{ account_id: FINANCING, flow_id: 1, amount: MORT + SUPER - 1_200_000, currency: "clp" }] },
    ];
    const own = lines.filter((l) => l.purchase_key !== "instB");
    const pout = applyCcFacturadoFinancingProjection(own, partial, FACTURADO);
    const pproj = pout.filter((l) => l.gastos_scope === "split_only" && l.expense_deposit_links != null);
    expect(pproj.length).toBe(4);
    expect(sum(pproj.map((l) => l.expense_deposit_links![0]!.carrying_clp))).toBe(CARRY);
    expect(sum(pproj.map((l) => l.expense_deposit_links![0]!.amortization_clp))).toBe(AMORT);
    const psplit = aggregateGastosFromLines(pout, CATS, "split");
    const pTotal = ["2026-06", ...MONTHS].reduce((s, m) => s + monthGastos(psplit.by_month, m), 0);
    expect(pTotal).toBe(CARRY + SUPER + (3 * 420_000 - 1_200_000));
  });

  it("no closed statement for the financed month → no interest gap line", () => {
    const { lines, links } = buildScenario();
    const out = applyCcFacturadoFinancingProjection(lines, links, () => null);
    const projected = out.filter((l) => l.gastos_scope === "split_only");
    expect(projected.length).toBe(6);
    expect(projected.some((l) => l.purchase_key.startsWith("financing-proj-gap:"))).toBe(false);
    const { by_month } = aggregateGastosFromLines(out, CATS, "split");
    expect(MONTHS.reduce((s, m) => s + monthGastos(by_month, m), 0)).toBe(F);
  });

  it("cuotas the financed card billed that month are not interest; any peso above the facturado is", () => {
    // ·0101 August 2026: facturado 1.xxx.xxx = purchases 1.xxx.xxx + 3x.xxx of the card's own
    // cuotas; paid by one 3-cuota Santander purchase whose cuotas sum to the facturado.
    const PURCHASES = 1_566_160;
    const FACT = 1_598_924;
    const build = (cuotaAmounts: number[]) => {
      const lines: FlowCcExpenseLineRow[] = [
        ccLine({ statement_line_id: 31, amount_clp: PURCHASES, category_slug: "supermarket", purchase_key: "line-pr:31" }),
      ];
      MONTHS.forEach((m, i) => lines.push(cuota("instC", m, i + 1, cuotaAmounts[i]!)));
      const links: CcFacturadoFinancingLink[] = [
        { id: 2, financed_account_id: FINANCED, financed_billing_month: "2026-06", financing: [{ account_id: FINANCING, purchase_key: "instC" }] },
      ];
      return applyCcFacturadoFinancingProjection(lines, links, () => FACT);
    };
    const gapOf = (out: FlowCcExpenseLineRow[]) =>
      out.filter((l) => l.purchase_key.startsWith("financing-proj-gap:")).reduce((s, l) => s + l.amount_clp, 0);

    // Σ cuotas == facturado: no gap, the projected months carry the purchases only.
    const exact = build([532_975, 532_975, 532_974]);
    expect(gapOf(exact)).toBe(0);
    const { by_month } = aggregateGastosFromLines(exact, CATS, "split");
    expect(MONTHS.reduce((s, m) => s + monthGastos(by_month, m), 0)).toBe(PURCHASES);
    // A plan without interest bills its principal exactly (its last cuota absorbs the split's
    // remainder), so one peso above the facturado is interest, carried as bills.
    expect(gapOf(build([532_975, 532_975, 532_975]))).toBe(1);
    expect(gapOf(build([532_976, 532_976, 532_976]))).toBe(4);
    // Partly financed (Σ cuotas < facturado): nothing to show.
    expect(gapOf(build([500_000, 500_000, 500_000]))).toBe(0);
  });

  it("no links → lines unchanged", () => {
    const { lines } = buildScenario();
    const out = applyCcFacturadoFinancingProjection(lines, []);
    expect(out.length).toBe(lines.length);
    expect(out.some((l) => l.gastos_scope === "split_only")).toBe(false);
    expect(out.every((l) => l.gastos_scope == null)).toBe(true);
  });

  it("a facturado paid partly in one charge spreads only the financed share", () => {
    const { lines } = buildScenario();
    const financedPrincipal = 1_200_000; // paid by instA: 3 × 420.000, 60.000 of interest
    const links: CcFacturadoFinancingLink[] = [
      {
        id: 1,
        financed_account_id: FINANCED,
        financed_billing_month: "2026-06",
        financing: [{ account_id: FINANCING, purchase_key: "instA" }],
        charges: [{ account_id: FINANCING, flow_id: 1, amount: F - financedPrincipal, currency: "clp" }],
      },
    ];
    // instB is not this link's: drop it from the scenario.
    const own = lines.filter((l) => l.purchase_key !== "instB");
    const out = applyCcFacturadoFinancingProjection(own, links, FACTURADO);
    const projected = out.filter((l) => l.gastos_scope === "split_only");
    const sum = (ls: FlowCcExpenseLineRow[]) => ls.reduce((s, l) => s + l.amount_clp, 0);
    const kept = projected.filter((l) => l.billing_month === "2026-06");
    const spread = projected.filter((l) => MONTHS.includes(l.billing_month));
    // What was paid outright stays in June, in each line's own category.
    expect(sum(kept)).toBe(F - financedPrincipal);
    expect(kept.every((l) => l.purchase_key.startsWith("financing-proj-rest:1:"))).toBe(true);
    // The cuotas carry the financed share plus their interest, and nothing more.
    expect(sum(spread.filter((l) => l.category_slug !== "bills"))).toBe(financedPrincipal);
    expect(sum(spread.filter((l) => l.category_slug === "bills"))).toBe(3 * 420_000 - financedPrincipal);
    expect(sum(projected)).toBe(F + 3 * 420_000 - financedPrincipal);
  });
});

describe("ccFacturadoFinancingProjection on a dollar card", () => {
  /** A dollar card line: its billing value in dollars (as every line of a card off a peso frame states), its pesos a stand-in. */
  const usdLine = (accountId: number, value: number, partial: Partial<FlowCcExpenseLineRow>) =>
    ccLine({ account_id: accountId, amount_clp: Math.round(value * 900), billing_value: { value, currency: "usd" }, ...partial });

  it("projects the link in dollars: slices to the cent, the interest gap, each slice's pesos at its day's mid", () => {
    const lines: FlowCcExpenseLineRow[] = [
      usdLine(USD_FINANCED, 120, { statement_line_id: 21, category_slug: "supermarket", purchase_key: "line-pr:21" }),
      usdLine(USD_FINANCED, 126.7, { statement_line_id: 22, category_slug: "restaurants", purchase_key: "line-pr:22" }),
    ];
    MONTHS.forEach((m, i) => {
      for (const [key, value] of [["usdA", 42], ["usdB", 43]] as const) {
        lines.push(
          usdLine(USD_FINANCING, value, {
            line_role: "installment_cuota",
            installment_flag: 1,
            nro_cuota_current: i + 1,
            nro_cuota_total: 3,
            billing_month: m,
            expense_month: m,
            purchase_key: key,
            category_slug: "no_cuenta",
          })
        );
      }
    });
    const links: CcFacturadoFinancingLink[] = [
      {
        id: 2,
        financed_account_id: USD_FINANCED,
        financed_billing_month: "2026-06",
        financing: [
          { account_id: USD_FINANCING, purchase_key: "usdA" },
          { account_id: USD_FINANCING, purchase_key: "usdB" },
        ],
      },
    ];
    // The financed statement billed exactly the two lines: 246,70; the cuotas paid 255,00.
    const out = applyCcFacturadoFinancingProjection(lines, links, () => 246.7);
    const projected = out.filter((l) => l.gastos_scope === "split_only");
    expect(projected.length).toBe(9);
    const usd = (l: FlowCcExpenseLineRow) => l.billing_value!.value;
    const byCat = (slug: string) => projected.filter((l) => l.category_slug === slug).map(usd);
    // 126,70 in three: 42,23 + 42,24 + 42,23 (to the cent, summing back).
    expect(byCat("restaurants")).toEqual([42.23, 42.24, 42.23]);
    expect(byCat("supermarket")).toEqual([40, 40, 40]);
    // The interest gap 8,30 as bills.
    expect(byCat("bills")).toEqual([2.77, 2.76, 2.77]);
    for (const l of projected) {
      expect(l.billing_value!.currency).toBe("usd");
      expect(l.amount_usd).toBe(usd(l));
      const day = l.purchase_on!;
      expect(l.amount_clp).toBe(Math.round(convertCurrency(usd(l), "usd", "clp", day, { side: "mid" })!));
    }
    expect(projected.filter((l) => l.category_slug === "restaurants").every((l) => l.installment_total_clp === 126.7)).toBe(true);
  });

  it("refuses a link whose financing cuotas are in another frame", () => {
    const lines: FlowCcExpenseLineRow[] = [
      usdLine(USD_FINANCED, 120, { statement_line_id: 21, category_slug: "supermarket", purchase_key: "line-pr:21" }),
      cuota("pesoA", "2026-07", 1, 42_000),
    ];
    const links: CcFacturadoFinancingLink[] = [
      { id: 3, financed_account_id: USD_FINANCED, financed_billing_month: "2026-06", financing: [{ account_id: FINANCING, purchase_key: "pesoA" }] },
    ];
    expect(() => applyCcFacturadoFinancingProjection(lines, links, () => 120)).toThrow(/pays a USD facturado/);
  });
});

describe("statementFacturadoInFrameForBillingMonth", () => {
  it("reads the closed CLP statement's total by statement month; buckets, USD and duplicates aside", () => {
    const accountId = getVitestSantanderCcMasterAccountId();
    expect(accountId).not.toBeNull();
    if (accountId == null) return;
    const tag = "vitest-facturado-financing";
    const ins = db.prepare(
      `INSERT INTO cc_statements (account_id, card_group, source_pdf, statement_date, currency, monto_facturado)
       VALUES (?, ?, ?, ?, ?, ?)`
    );
    const ids: number[] = [];
    const add = (src: string, date: string, currency: string, total: number | null, cardGroup = "A") =>
      ids.push(Number(ins.run(accountId, cardGroup, src, date, currency, total).lastInsertRowid));
    try {
      add(`${tag}.pdf`, "25/08/2026", "clp", 1_598_924);
      // Second physical copy of the same statement (filed under another card slot, as the
      // 0113/legacy corpus is): same total, must collapse rather than double.
      add(`${tag}.pdf`, "25/08/2026", "clp", 1_598_924, "B");
      add(`${tag}-usd.pdf`, "25/08/2026", "usd", 100);
      add(`import:web-paste|open|2026-09|${tag}`, "20/09/2026", "clp", 999);
      expect(statementFacturadoInFrameForBillingMonth(accountId, "2026-08")).toBe(1_598_924);
      expect(statementFacturadoInFrameForBillingMonth(accountId, "2026-09")).toBeNull();
      add(`${tag}-conflict.pdf`, "26/08/2026", "clp", 1_600_000);
      expect(() => statementFacturadoInFrameForBillingMonth(accountId, "2026-08")).toThrow(/different monto_facturado/);
    } finally {
      for (const id of ids) db.prepare(`DELETE FROM cc_statements WHERE id = ?`).run(id);
    }
  });
});
