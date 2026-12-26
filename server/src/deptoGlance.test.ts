import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addCalendarMonths } from "nw-tracker-contracts";
import { addDaysIso } from "nw-tracker-contracts/formats/dates";
import type { DeptoMortgageSheetRow, DeptoProjectionLineDto, DeptoValuePointDto } from "nw-tracker-contracts/dto";
import { db } from "./db.js";
import { loanAccountImportKey, propertyAccountImportKey } from "./accountIdentityKeys.js";
import { placeAccount, removeAccountPlacement } from "./accountPlacement.js";
import { propertyLoanPairs } from "./accountRoles.js";
import { accountMarkClpSeriesOnGrid, accountMarkClpSeriesOnGridUncached, type MarkSeriesAccountRef } from "./accountMarkDailyCache.js";
import { accountTodayValue } from "./accountTodayValue.js";
import { buildAccountDetailBundle } from "./accountDetailBundle.js";
import { cachedAccountDetailBundle } from "./accountDetailBundle.js";
import { clearAggregationCache } from "./cacheRegistry.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import {
  deptoPaymentHumanNote,
  insertLoanPaymentRow,
  loanPaymentColumnsFromPaymentRow,
  mortgageFlowKindFromCuota,
  upsertPropertyAppraisalUf,
  type DeptoDividendosPaymentRow,
} from "./deptoDividendosLedger.js";
import {
  buildDeptoGlanceForAccount,
  deptoCostBand,
  deptoMonthSplit,
  deptoPrepayBlockForBenchmark,
  deptoProjection,
  niceCeil,
  projectPayoff,
} from "./deptoGlance.js";
import { listBenchmarks } from "./benchmarkLevels.js";
import { deptoLedgerForLoan } from "./deptoLedgerFromMovements.js";
import { monthlyRateOfAnnual } from "./loanRate.js";
import { loanTerms } from "./loanTerms.js";
import { mortgageLedgerDto, mortgageLedgerRowDto } from "./mortgageLedgerDto.js";
import { buildMortgageCompleteness, setLoanFields } from "./mortgageCompleteness.js";
import { loanFieldConditionKey, settleLoanFieldConditions } from "./loanFieldConditions.js";
import { dropLenderFields } from "./loanFieldStatements.js";
import { openAppMessageKeys } from "./appMessages.js";
import { toMinorIn } from "./displayUnits.js";
import { computeMortgageScenarioPaymentUf } from "./mortgageScenarioPayments.js";
import { createRealEstatePlace } from "./flowsRealEstateExpenses.js";
import { syncLoanPaymentFlowParts } from "./flows/loanPaymentParts.js";
import { storedPairRate } from "./rates.js";
import { ufProjector } from "./ufProjection.js";
import { mortgageUpcomingMonthsByLoan } from "./upcomingPayments.js";

/** The month of the loan's 5 % a year. */
const MONTH_AT_5 = 1.05 ** (1 / 12) - 1;

describe("niceCeil", () => {
  it("rounds up to the next nice number", () => {
    expect(niceCeil(79.3)).toBe(80);
    expect(niceCeil(80.4)).toBe(100);
    expect(niceCeil(950_000)).toBe(1_000_000);
    expect(niceCeil(1)).toBe(1);
    expect(() => niceCeil(0)).toThrow();
  });
});

describe("projectPayoff", () => {
  it("amortizes the usual pace each cuota, interest on the balance before it", () => {
    const p = projectPayoff({ balance: 120, interestOnly: 0, monthlyRate: 0.01, firstDate: "2030-01-11", cuotaDay: 11, asOf: "2029-12-20", mode: { pace: 10 } });
    expect(p.cuotas).toBe(12);
    expect(p.years).toBe(1);
    expect(p.end_date).toBe("2030-12-11");
    // 1 % of 120, 110, …, 10.
    expect(p.interest_loan).toBeCloseTo(7.8, 9);
    expect(p.path[0]).toEqual({ date: "2029-12-20", balance_loan: 120 });
    expect(p.path[1]).toEqual({ date: "2030-01-11", balance_loan: 110 });
    expect(p.path[p.path.length - 1]!.balance_loan).toBe(0);
    expect(p.amortization_loan).toBe(10);
  });

  it("pays the annuity that ends at the term: a level payment, exactly that many cuotas", () => {
    const r = 0.004;
    const k = 24;
    const p = projectPayoff({ balance: 1000, interestOnly: 0, monthlyRate: r, firstDate: "2030-01-11", cuotaDay: 11, asOf: "2030-01-01", mode: { annuityCuotas: k } });
    expect(p.cuotas).toBe(k);
    expect(p.end_date).toBe("2031-12-11");
    const pmt = (1000 * r) / (1 - (1 + r) ** -k);
    expect(p.interest_loan).toBeCloseTo(k * pmt - 1000, 6);
    expect(p.amortization_loan).toBeNull();
  });

  it("keeps the loan's day where the month has it, and takes the last one where it does not", () => {
    const p = projectPayoff({ balance: 40, interestOnly: 0, monthlyRate: 0, firstDate: "2030-01-31", cuotaDay: 31, asOf: "2030-01-01", mode: { pace: 10 } });
    expect(p.path.slice(1).map((x) => x.date)).toEqual(["2030-01-31", "2030-02-28", "2030-03-31", "2030-04-30"]);
  });

  it("refuses a pace that pays nothing down", () => {
    expect(() =>
      projectPayoff({ balance: 10, interestOnly: 0, monthlyRate: 0.01, firstDate: "2030-01-11", cuotaDay: 11, asOf: "2030-01-01", mode: { pace: 0 } })
    ).toThrow(/pays nothing/);
  });
});

describe("deptoCostBand", () => {
  const parts = [
    // Twelve months of carrying 100 and amortization 50; one month with a large extra amortization.
    ...Array.from({ length: 16 }, (_, i) => addCalendarMonths("2025-01", i)).flatMap((month) => [
      { month, kind: "mortgage_carrying", amount: 100 },
      { month, kind: "mortgage_amortization", amount: 50 },
    ]),
    { month: "2025-06", kind: "gastos_comunes", amount: 70 },
    { month: "2025-06", kind: "gastos_comunes", amount: 5 },
    { month: "2025-09", kind: "mortgage_extra_amortization", amount: 900 },
  ];

  it("lays out every month, a cap from the largest cost and the last complete 12 months", () => {
    const band = deptoCostBand({ placeSlug: "p", parts, currentMonth: "2026-05" })!;
    expect(band.kinds).toEqual([
      { kind: "mortgage_carrying", direction: "cost" },
      { kind: "mortgage_amortization", direction: "equity" },
      { kind: "gastos_comunes", direction: "cost" },
      { kind: "mortgage_extra_amortization", direction: "equity" },
    ]);
    expect(band.months.map((m) => m.month)).toEqual(Array.from({ length: 16 }, (_, i) => addCalendarMonths("2025-01", i)));
    const june = band.months.find((m) => m.month === "2025-06")!;
    expect(june.values).toEqual({ mortgage_carrying: 100, mortgage_amortization: 50, gastos_comunes: 75, mortgage_extra_amortization: 0 });
    expect([june.cost_total, june.equity_total]).toEqual([175, 50]);
    // The largest cost month is 175 → 200; the extra-amortization month goes past it.
    expect(band.axis).toEqual({ cap: 200, ticks: [100, 200] });
    expect(band.months.filter((m) => m.equity_over_cap).map((m) => m.month)).toEqual(["2025-09"]);
    // Two months before May 2026 is March: April 2025 … March 2026.
    expect(band.window).toMatchObject({ from: "2025-04", to: "2026-03", cost: 1275, equity: 1500, total: 2775 });
    expect(band.months.filter((m) => m.in_window)).toHaveLength(12);
    expect(band.window!.rows.map((r) => [r.kind, r.total])).toEqual([
      ["mortgage_carrying", 1200],
      ["gastos_comunes", 75],
      ["mortgage_amortization", 600],
      ["mortgage_extra_amortization", 900],
    ]);
    expect(band.window!.rows.find((r) => r.kind === "mortgage_carrying")!.share).toBe(1);
    expect(band.window!.cost_share + band.window!.equity_share).toBeCloseTo(1, 12);
  });

  it("clips the window to the months on file, and has none before a month is complete", () => {
    expect(deptoCostBand({ placeSlug: "p", parts, currentMonth: "2025-08" })!.window).toMatchObject({ from: "2025-01", to: "2025-06" });
    expect(deptoCostBand({ placeSlug: "p", parts, currentMonth: "2025-02" })!.window).toBeNull();
  });

  it("throws on a kind the expenses chart does not know", () => {
    expect(() => deptoCostBand({ placeSlug: "p", parts: [{ month: "2025-01", kind: "boat", amount: 1 }], currentMonth: "2025-05" })).toThrow(
      /boat/
    );
  });
});

describe("deptoMonthSplit", () => {
  const row = (over: Partial<DeptoMortgageSheetRow>): DeptoMortgageSheetRow =>
    ({ cuota: "7", occurred_on: "2026-03-11", loan_currency: "uf", payment_currency: "clp", pago_pay: 1000, amortizacion_total_pay: 600, ...over }) as DeptoMortgageSheetRow;
  const points: DeptoValuePointDto[] = [
    { date: "2026-02-28", value: 10_000, mortgage: 5_000, deposited: 0, equity: 5_000 },
    { date: "2026-03-20", value: 10_100, mortgage: 4_420, deposited: 0, equity: 5_680 },
  ];

  it("splits the month's P/L into the cuota's cost and the currency move", () => {
    // Δ equity 680 − paid 1000 = −320. Cuota part 600 − 1000 = −400; currency 100 − (−580 + 600) = 80.
    const s = deptoMonthSplit({ points, ledger: [row({})], unit: "clp", pl: -320 })!;
    expect(s).toMatchObject({ month: "2026-03", cuotas: ["7"], cuota_part: -400, currency_part: 80, cuota_share: 1, currency_share: 0.2 });
  });

  it("throws when the parts do not add up to the month's P/L", () => {
    expect(() => deptoMonthSplit({ points, ledger: [row({})], unit: "clp", pl: -300 })).toThrow(
      /does not add up/
    );
  });

  it("has no currency part when the currency did not move", () => {
    // The value holds and the balance falls by exactly the 600 amortized: the P/L is the cuota's cost.
    const still: DeptoValuePointDto[] = [points[0]!, { ...points[1]!, value: 10_000, mortgage: 4_400, equity: 5_600 }];
    const s = deptoMonthSplit({ points: still, ledger: [row({})], unit: "clp", pl: -400 })!;
    expect(s).toMatchObject({ cuota_part: -400, currency_part: null, currency_share: 0, cuota_share: 1 });
  });

  it("has no split without a previous month-end", () => {
    expect(deptoMonthSplit({ points: points.slice(1), ledger: [], unit: "clp", pl: 0 })).toBeNull();
  });
});

/**
 * A property bought four months ago with a 3.000-unit loan in the loan currency: four cuotas of
 * 10 amortized (5 + 5 extra) and a prepago of 200, synthetic and cleaned up; its place carries
 * the cuotas into the cost band.
 */
describe("the property and mortgage pages on one ledger", () => {
  const KEY = "vitest_glance";
  const PLACE = "vitest_glance_place";
  let prop = 0;
  let loan = 0;
  let skip = false;
  const today = chileCalendarTodayYmd();
  const month = (k: number) => addCalendarMonths(today.slice(0, 7), k);
  const uf = (d: string) => {
    const r = storedPairRate("uf", "clp", d);
    if (!r) throw new Error(`test DB has no UF on ${d}`);
    return r.mid;
  };
  const pieDate = `${month(-4)}-04`;
  const cuotaDates = [`${month(-3)}-11`, `${month(-2)}-11`, `${month(-1)}-11`, `${month(0)}-01`];
  const prepagoDate = `${month(-2)}-20`;
  let rows: DeptoDividendosPaymentRow[] = [];
  let SPY_DIVIDEND_DAY = "";
  let insertedDividend = false;

  beforeAll(() => {
    skip = propertyLoanPairs().length > 0;
    if (skip) return;
    const group = (slug: string) => (db.prepare(`SELECT id FROM asset_groups WHERE slug = ?`).get(slug) as { id: number }).id;
    const ins = db.prepare(`INSERT INTO accounts (asset_group_id, name, notes, import_key) VALUES (?, ?, 'vitest', ?)`);
    prop = Number(ins.run(group("real_estate__property"), "Glance home", propertyAccountImportKey(KEY)).lastInsertRowid);
    loan = Number(ins.run(group("liabilities__mortgage"), "Glance loan", loanAccountImportKey(KEY)).lastInsertRowid);
    // The property in its net-worth bucket (its dashboard row reads the bucket); a loan has none.
    placeAccount(prop);
    upsertPropertyAppraisalUf(prop, pieDate, 5000);
    // The default benchmark reinvests SPY dividends: the lean test DB stores none.
    if (!db.prepare(`SELECT 1 FROM equity_dividends WHERE ticker = 'SPY'`).get()) {
      SPY_DIVIDEND_DAY = (
        db.prepare(`SELECT MIN(trade_date) AS d FROM equity_daily WHERE ticker = 'SPY' AND trade_date >= ?`).get(`${month(-8)}-01`) as { d: string }
      ).d;
      db.prepare(`INSERT INTO equity_dividends (ticker, ex_date, amount, currency) VALUES ('SPY', ?, 1.5, 'usd')`).run(SPY_DIVIDEND_DAY);
      insertedDividend = true;
    }

    const pesos = (u: number, d: string) => Math.round(u * uf(d));
    const cuota = (n: number, d: string, balance: number): DeptoDividendosPaymentRow => {
      const parts = { amortizacion_clp: pesos(5, d), amortizacion_ext_clp: pesos(5, d), interes_clp: pesos(12, d), incendio_clp: pesos(1, d), desgravamen_clp: pesos(0.1, d) };
      return {
        cuota: String(n),
        occurred_on: d,
        amount_clp: Object.values(parts).reduce((a, b) => a + b, 0),
        credito_restante_uf: balance,
        min_uf: 15,
        max_uf: 80,
        ...parts,
      };
    };
    const prepagoParts = { amortizacion_clp: 0, amortizacion_ext_clp: pesos(200, prepagoDate), interes_clp: pesos(1, prepagoDate), incendio_clp: 0, desgravamen_clp: 0 };
    rows = [
      {
        cuota: "pie", occurred_on: pieDate, amount_clp: pesos(2000, pieDate), credito_restante_uf: 3000, min_uf: null, max_uf: null,
        amortizacion_clp: null, amortizacion_ext_clp: null, interes_clp: null, incendio_clp: null, desgravamen_clp: null,
      },
      cuota(1, cuotaDates[0]!, 2990),
      cuota(2, cuotaDates[1]!, 2980),
      { cuota: "prepago 1", occurred_on: prepagoDate, amount_clp: prepagoParts.amortizacion_ext_clp + prepagoParts.interes_clp, credito_restante_uf: 2780, min_uf: null, max_uf: null, ...prepagoParts },
      cuota(3, cuotaDates[2]!, 2770),
      cuota(4, cuotaDates[3]!, 2760),
    ];
    const insMov = db.prepare(`INSERT INTO movements (account_id, amount_minor, currency, occurred_on, note, flow_kind) VALUES (?, ?, 'clp', ?, ?, ?)`);
    for (const r of rows) {
      const p = insMov.run(prop, r.amount_clp, r.occurred_on, deptoPaymentHumanNote("property", r.cuota, false), null);
      insertLoanPaymentRow({ movement_id: Number(p.lastInsertRowid), loan_account_id: loan, leg: "property", origin: "import", ...loanPaymentColumnsFromPaymentRow(r) });
      if (r.cuota === "pie") continue;
      const m = insMov.run(loan, r.amount_clp, r.occurred_on, deptoPaymentHumanNote("loan", r.cuota, false), mortgageFlowKindFromCuota(r.cuota));
      insertLoanPaymentRow({ movement_id: Number(m.lastInsertRowid), loan_account_id: loan, leg: "loan", origin: "import", ...loanPaymentColumnsFromPaymentRow(r) });
    }
    syncLoanPaymentFlowParts([]);
    createRealEstatePlace({ slug: PLACE, label: "Glance place", propertyAccountId: prop });
    clearAggregationCache();
  });

  afterAll(() => {
    if (skip) return;
    db.prepare(`DELETE FROM expense_accounts WHERE slug = ?`).run(PLACE);
    if (insertedDividend) db.prepare(`DELETE FROM equity_dividends WHERE ticker = 'SPY' AND ex_date = ?`).run(SPY_DIVIDEND_DAY);
    removeAccountPlacement(prop);
    for (const id of [prop, loan]) {
      db.prepare(`DELETE FROM movements WHERE account_id = ?`).run(id);
      db.prepare(`DELETE FROM valuations WHERE account_id = ?`).run(id);
      db.prepare(`DELETE FROM accounts WHERE id = ?`).run(id);
    }
    clearAggregationCache();
  });

  it("builds the property page: equity, ownership, the month's split, the cost band", async () => {
    if (skip) return;
    const bundle = (await buildAccountDetailBundle(prop, "clp", "monthly"))!;
    const g = bundle.depto_glance!;
    expect(g.kind).toBe("property");
    if (g.kind !== "property") return;
    expect([g.loan_currency, g.payment_currency, g.unit]).toEqual(["uf", "clp", "clp"]);
    expect(g.header.hero_loan).toBe(2240);
    expect(g.header.hero).toBe(bundle.dashboard_account_row!.current_value);
    expect(g.header.strip.total).toBe(bundle.dashboard_account_row!.delta_total);

    const v = g.property.value;
    expect(v.ownership).toEqual({ owned_loan: 2240, owed_loan: 2760, owned_share: 2240 / 5000, owed_share: 2760 / 5000 });
    expect(v.prepagos).toEqual([{ date: prepagoDate, amount_loan: expect.closeTo(200, 3) }]);
    expect(v.pie.pie).toBe(rows[0]!.amount_clp);
    expect(v.purchase).toMatchObject({ date: pieDate, value: 5000 * uf(pieDate) });
    for (const p of v.points) expect(p.value - p.mortgage).toBeCloseTo(p.equity, 6);

    // This month paid cuota 4: what did not become equity is its interest and insurance.
    const c4 = rows[5]!;
    const split = g.property.pl.this_month!;
    expect(split.cuotas).toEqual(["4"]);
    expect(split.cuota_part).toBe(-(c4.interes_clp! + c4.incendio_clp! + c4.desgravamen_clp!));
    expect(split.cuota_part + split.currency_part!).toBeCloseTo(split.pl, 0);
    expect(split.pl).toBe(bundle.dashboard_account_row!.delta_month);
    const months = g.property.pl.months;
    expect(months[months.length - 1]!.pl_cumulative).toBeCloseTo(g.property.pl.total.pl, 0);

    const cost = g.property.cost!;
    expect(cost.place_slug).toBe(PLACE);
    expect(cost.kinds.map((k) => k.kind)).toEqual(["mortgage_carrying", "mortgage_amortization", "mortgage_extra_amortization"]);
    expect(cost.months.map((m) => m.month)).toEqual([month(-3), month(-2), month(-1), month(0)]);
    const first = cost.months[0]!;
    const c1 = rows[1]!;
    expect(first.values).toEqual({
      mortgage_carrying: c1.interes_clp! + c1.incendio_clp! + c1.desgravamen_clp!,
      mortgage_amortization: c1.amortizacion_clp,
      mortgage_extra_amortization: c1.amortizacion_ext_clp,
    });
    expect(cost.window).toMatchObject({ from: month(-3), to: month(-2) });
    expect(g.property.movement_count).toBe(rows.length);
  });

  it("builds the mortgage page of a loan nobody stated the rate or term of, without what needs them; typing them brings it back", async () => {
    if (skip) return;
    const page = async () => {
      const g = (await cachedAccountDetailBundle(loan, "clp", "monthly"))!.depto_glance!;
      if (g.kind !== "mortgage") throw new Error("not the mortgage page");
      return g;
    };
    const upcomingItems = () => mortgageUpcomingMonthsByLoan(today, "clp").filter((l) => l.loanAccountId === loan).flatMap((l) => l.months.flatMap((m) => m.items));
    // Nobody stated how the cuota is set: the page stands, with no cuota ahead and nothing projected.
    const untyped = await page();
    expect(untyped.header.hero_loan).toBe(2760);
    expect(untyped.mortgage.payments.rows).toHaveLength(5);
    expect(untyped.mortgage).toMatchObject({ payments: { next: null }, projection: null });
    expect(mortgageUpcomingMonthsByLoan(today, "clp").some((l) => l.loanAccountId === loan)).toBe(false);
    // Nor what its lender charges on: the cuotas ahead are listed on their day, their amounts not known.
    setLoanFields(loan, { payment_type: "variable", cuota_day: 11, annual_rate: 0.05, term_cuotas: 360 });
    const unstatedDebt = await page();
    expect(unstatedDebt.header.hero_loan).toBe(2760);
    expect(unstatedDebt.mortgage).toMatchObject({ payments: { next: { cuota: "5", min_loan: null } }, projection: null });
    const waiting = upcomingItems();
    expect(waiting.length).toBeGreaterThan(2);
    expect(waiting.map((i) => [i.cuota, i.amount, i.amount_in_unit])).toEqual(waiting.map((_, k) => [5 + k, null, null]));
    setLoanFields(loan, { annual_rate: null, term_cuotas: null, grace_cuotas: 0, charged_outside_balance_loan: 0 });

    const bare = await page();
    expect(bare.header.hero_loan).toBe(2760);
    expect(bare.mortgage.payments.next).toMatchObject({ cuota: "5", min_loan: null, min_pay: null, min_share: null, max_loan: 80 });
    expect(bare.mortgage.projection).toBeNull();
    // Still listed, at the pace its cuotas had.
    expect(upcomingItems()[0]).toMatchObject({ cuota: 5, bounds_clp: null });
    expect(listBenchmarks().some((b) => b.loan != null)).toBe(false);

    // The cached pages follow the typed figures by themselves: the write is logged.
    setLoanFields(loan, { annual_rate: 0.05, term_cuotas: 360 });
    expect((await page()).mortgage.projection).not.toBeNull();
    expect((await page()).mortgage.payments.next!.min_loan).toBeGreaterThan(0);
  });

  it("builds the mortgage page: the payments list, the balance band and the payoff projection", async () => {
    if (skip) return;
    const bundle = (await buildAccountDetailBundle(loan, "clp", "monthly"))!;
    const g = bundle.depto_glance!;
    expect(g.kind).toBe("mortgage");
    if (g.kind !== "mortgage") return;
    expect(g.header.hero_loan).toBe(2760);

    const p = g.mortgage.payments;
    expect(p.rows.map((r) => r.key)).toEqual(["4", "3", "prepago 1", "2", "1"]);
    expect(p.rows.map((r) => r.number)).toEqual([4, 3, 1, 2, 1]);
    const loanRows = rows.slice(1);
    expect(p.totals.paid_pay).toBe(loanRows.reduce((s, r) => s + r.amount_clp, 0));
    expect(p.totals.count).toBe(5);
    expect(p.totals.bar.segments.reduce((s, x) => s + x.share, 0)).toBeCloseTo(1, 12);
    expect(p.rows.find((r) => r.kind === "prepago")!.bar).toEqual({ segments: [{ part: "prepago", share: 1 }], clipped: true });
    expect(p.next).toMatchObject({ cuota: "5" });
    // Every payment amortized something above the minimum: each row has a cell in the endpoint's block.
    const prepay = deptoPrepayBlockForBenchmark(loan, p.default_benchmark, "clp")!;
    expect(Object.keys(prepay.rows).sort()).toEqual(p.rows.map((r) => r.key).sort());
    expect(prepay.totals.covered_payments).toBe(p.rows.length);

    const b = g.mortgage.balance;
    expect(b.points.map((x) => x.kind)).toEqual(["start", "cuota", "cuota", "prepago", "cuota", "cuota"]);
    expect(b.points[3]!.step_loan).toBeCloseTo(-200, 9);
    expect(b).toMatchObject({ original_loan: 3000, left_loan: 2760, paid_loan: 240 });
    expect(b.prepaid_loan).toBeCloseTo(200, 9);
    expect(b.cuotas_paid_loan).toBeCloseTo(40, 9);
    expect(b.financing_cost.total).toBe(bundle.dashboard_account_row!.delta_total);

    const proj = g.mortgage.projection!;
    expect(proj.lines.map((l) => l.kind)).toEqual(["usual", "minimum"]);
    const [usual, minimum] = proj.lines as [DeptoProjectionLineDto, DeptoProjectionLineDto];
    expect(usual.payoff.amortization_loan).toBeCloseTo(10, 3);
    expect(usual.payment_loan).toBe(proj.terms.find((t) => t.highlighted)!.payment_loan);
    expect(usual.payoff.cuotas).toBe(276);
    // The minimum of cuota 5 is spread over the term's cuotas left.
    expect(minimum.payoff.cuotas).toBe(360 - 5 + 1);
    // Its first cuota is the next cuota's minimum by the formula, insurance aside, whatever rate the last cuota was charged.
    const firstMinimum = async (rate: number) => {
      setLoanFields(loan, { annual_rate: rate });
      const at = (await cachedAccountDetailBundle(loan, "clp", "monthly"))!.depto_glance!;
      if (at.kind !== "mortgage") throw new Error("not the mortgage page");
      const paidDown = 2760 - at.mortgage.projection!.lines[1]!.payoff.path[1]!.balance_loan;
      return { monthly_rate: at.mortgage.monthly_rate, firstCuota: paidDown + 2760 * monthlyRateOfAnnual(rate), formula: computeMortgageScenarioPaymentUf(2760, 356, 0, rate)! };
    };
    try {
      const at = await firstMinimum(0.08);
      expect(at.firstCuota).toBeCloseTo(at.formula, 4);
      expect(at.monthly_rate).toBe(g.mortgage.monthly_rate);
      expect(at.monthly_rate).not.toBeCloseTo(monthlyRateOfAnnual(0.08), 4);
    } finally {
      setLoanFields(loan, { annual_rate: 0.05 });
    }
    expect(proj.saving!.interest_loan).toBeCloseTo(minimum.payoff.interest_loan - usual.payoff.interest_loan, 9);
    expect(proj.terms.map((t) => t.term)).toEqual([30, 25, "usual", 20, 15, 12, 10, 5, "max"]);
    expect(proj.terms.find((t) => t.highlighted)!.years).toBe(23);
  });

  it.each([
    ["cuota", 0],
    ["prepayment", 0],
    ["cuota", 1],
  ])("a loan its last %s paid off, with %i coins of rounding left, shows no next cuota and no projection: the page says it is paid", async (by, coins) => {
    if (skip) return;
    const page = async () => {
      clearAggregationCache();
      const g = (await buildAccountDetailBundle(loan, "clp", "monthly"))!.depto_glance!;
      if (g.kind !== "mortgage") throw new Error("not the mortgage page");
      return g.mortgage;
    };
    const set = db.prepare(`UPDATE loan_payments SET cuota = ?, balance_after_minor = ? WHERE loan_account_id = ? AND cuota = ?`);
    const label = by === "cuota" ? "4" : "prepago 2";
    expect(await page()).toMatchObject({ paid_off_on: null, projection: expect.anything() });
    set.run(label, coins, loan, "4");
    try {
      for (const type of ["variable", "fixed"] as const) {
        setLoanFields(loan, { payment_type: type, agreed_payment_loan: type === "fixed" ? 23.5 : null, term_cuotas: null });
        const paid = await page();
        expect(paid).toMatchObject({ paid_off_on: cuotaDates[3], payments: { next: null }, projection: null, balance: { left_loan: coins / 1e4 } });
        expect(paid.payments.rows).toHaveLength(5);
        // Nor is it asked for what only a cuota to come needs.
        expect(buildMortgageCompleteness().entries.find((e) => e.loan_account_id === loan)!.fields.flatMap((f) => f.needed_for).filter((f) => f !== "benchmark")).toEqual([]);
        expect(mortgageUpcomingMonthsByLoan(today, "clp").some((l) => l.loanAccountId === loan)).toBe(false);
      }
    } finally {
      setLoanFields(loan, { payment_type: "variable", agreed_payment_loan: null, term_cuotas: 360 });
      set.run("4", toMinorIn(2760, "uf"), loan, label);
      clearAggregationCache();
    }
  });

  it("sends one line, and marks its term, where the usual pace is the minimum's own path", async () => {
    if (skip) return;
    // At no interest the annuity is a level amortization: 2760 over 276 cuotas is the 10 a month he pays.
    setLoanFields(loan, { annual_rate: 0, term_cuotas: 280 });
    try {
      const g = (await cachedAccountDetailBundle(loan, "clp", "monthly"))!.depto_glance!;
      if (g.kind !== "mortgage") throw new Error("not the mortgage page");
      const { lines, saving, terms } = g.mortgage.projection!;
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({ kind: "usual", payoff: { cuotas: 276 } });
      expect(saving).toBeNull();
      expect(terms.some((t) => t.term === "usual")).toBe(false);
      expect(terms.filter((t) => t.highlighted).map((t) => t.years)).toEqual([280 / 12]);
      setLoanFields(loan, { term_cuotas: 281 });
      const other = (await cachedAccountDetailBundle(loan, "clp", "monthly"))!.depto_glance!;
      if (other.kind !== "mortgage") throw new Error("not the mortgage page");
      expect(other.mortgage.projection!.lines).toHaveLength(2);
    } finally {
      setLoanFields(loan, { annual_rate: 0.05, term_cuotas: 360 });
    }
  });

  it("marks the maximum, with no term beside it, where the usual payment is the maximum", () => {
    if (skip) return;
    const sheet = deptoLedgerForLoan(loan);
    const ledger = sheet.map(mortgageLedgerRowDto);
    const next = mortgageLedgerDto({ accountId: loan, ledger: sheet, rows: sheet, loanAccountId: loan }).payment_scenarios!.find((s) => s.is_next_payment)!;
    const strip = (max: number) =>
      deptoProjection({
        ledger, terms: loanTerms(loan), unit: "clp", asOf: today,
        next: { ...next, scenarios: next.scenarios.map((c) => (c.term === "max" ? { ...c, payment_loan: max } : c)) },
      })!;
    const usual = strip(80).lines[0]!.payment_loan!;
    const { lines, terms } = strip(usual);
    expect(terms.filter((t) => t.highlighted || t.term === "usual").map((t) => t.term)).toEqual(["max"]);
    expect(lines).toHaveLength(2);
  });

  it("lists the mortgage in «Upcoming» at the page's usual payment, the minimum and maximum as bounds", async () => {
    if (skip) return;
    const proj = (await buildAccountDetailBundle(loan, "clp", "monthly"))!.depto_glance!;
    if (proj.kind !== "mortgage") throw new Error("not the mortgage page");
    const usual = proj.mortgage.projection!.lines[0]!.payment_loan!;
    const items = mortgageUpcomingMonthsByLoan(today, "clp")
      .filter((l) => l.loanAccountId === loan)
      .flatMap((l) => l.months.flatMap((m) => m.items));
    expect(items[0]).toMatchObject({ cuota: 5, estimated: true });
    const { min, max } = items[0]!.bounds_clp!;
    expect(min).toBeLessThan(max);
    const atPace = Math.round(usual * ufProjector().ufOn(items[0]!.due_iso));
    expect(items[0]!.amount).toBe(Math.min(Math.max(atPace, min), max));
    // The month total counts the one figure shown.
    const month = mortgageUpcomingMonthsByLoan(today, "clp").find((l) => l.loanAccountId === loan)!.months[0]!;
    expect(month.total_in_unit).toBe(month.items.reduce((a, i) => a + i.amount_in_unit!, 0));
  });

  it("counts what is charged on beyond the stated balance in every cuota ahead, and in what is owed and the net equity only once it is stated to be owed", async () => {
    if (skip) return;
    const page = async () => {
      const g = (await cachedAccountDetailBundle(loan, "clp", "monthly"))!.depto_glance!;
      if (g.kind !== "mortgage") throw new Error("not the mortgage page");
      return g;
    };
    const values = () => [loan, prop].map((id) => accountTodayValue(id)!.value_clp);
    const [owedBefore, equityBefore] = values() as [number, number];
    // The cached past days, from before the first cuota to yesterday: the write reaches both accounts.
    const opened = deptoLedgerForLoan(loan)[0]!.occurred_on;
    const days: string[] = [];
    for (let d = opened; d < today; d = addDaysIso(d, 1)) days.push(d);
    const refs = [loan, prop].map((id) => db.prepare(`SELECT a.id AS account_id, g.slug AS bucket_slug FROM accounts a JOIN asset_groups g ON g.id = a.asset_group_id WHERE a.id = ?`).get(id) as MarkSeriesAccountRef);
    const past = () => refs.map((ref) => accountMarkClpSeriesOnGrid(ref, days));
    const pastBefore = past();
    const before = await page();
    const insurance = deptoLedgerForLoan(loan).at(-1)!.total_seguros_uf!;
    const minimumWith = computeMortgageScenarioPaymentUf(2767.25, 356, insurance, 0.05);
    try {
      for (const answer of [null, "not_owed"] as const) {
        setLoanFields(loan, { charged_outside_balance_loan: 7.25, outside_balance_owed: answer });
        const g = await page();
        expect(g.header.hero_loan).toBe(2760);
        expect(g.mortgage.balance).toMatchObject({ left_loan: 2760, outside_balance_loan: 0 });
        expect(g.mortgage.payments.next!.min_loan).toBe(minimumWith);
        expect(values()).toEqual([owedBefore, equityBefore]);
        expect(past()).toEqual(pastBefore);
        // The path to nothing owed depends on the answer.
        if (answer == null) expect(g.mortgage.projection).toBeNull();
        else for (const { payoff } of g.mortgage.projection!.lines) expect([payoff.path[0]!.balance_loan, payoff.path.at(-1)!.balance_loan]).toEqual([2760, 0]);
      }
      setLoanFields(loan, { outside_balance_owed: "owed" });
      const after = await page();
      expect(after.header.hero_loan).toBe(2767.25);
      expect(after.mortgage.balance).toMatchObject({ left_loan: 2767.25, outside_balance_loan: 7.25 });
      expect(after.mortgage.payments.rows.map((r) => r.balance_loan)).toEqual(before.mortgage.payments.rows.map((r) => r.balance_loan));
      // The same pesos leave the net equity as enter the debt.
      const [owed, equity] = values() as [number, number];
      expect(owed / owedBefore).toBeCloseTo(2767.25 / 2760, 6);
      expect(equityBefore - equity).toBeCloseTo(owed - owedBefore, -1);
      const pastAfter = past();
      expect(pastAfter).toEqual(refs.map((ref) => accountMarkClpSeriesOnGridUncached(ref, days)));
      expect(pastAfter.map((values) => values[0])).toEqual(pastBefore.map((values) => values[0]));
      expect(pastAfter[0]!.at(-1)).toBeGreaterThan(pastBefore[0]!.at(-1)!);
      expect(pastAfter[1]!.at(-1)).toBeLessThan(pastBefore[1]!.at(-1)!);
      expect(after.mortgage.payments.next!.min_loan).toBe(minimumWith);
      const minimum = after.mortgage.projection!.lines.find((l) => l.kind === "minimum")!;
      expect(minimum.payoff.path[0]!.balance_loan).toBe(2767.25);
      expect(minimum.payoff.path.at(-1)!.balance_loan).toBeCloseTo(0, 6);
    } finally {
      setLoanFields(loan, { charged_outside_balance_loan: 0 });
    }
    expect(values()).toEqual([owedBefore, equityBefore]);
    expect(past()).toEqual(pastBefore);
  });

  it("a prepayment after the last cuota moves the next minimum, the terms, the projection and «Upcoming» together", async () => {
    if (skip) return;
    const page = async () => {
      clearAggregationCache();
      const g = (await buildAccountDetailBundle(loan, "clp", "monthly"))!.depto_glance!;
      if (g.kind !== "mortgage") throw new Error("not the mortgage page");
      return g.mortgage;
    };
    // The last cuota becomes a prepayment: cuota 4 is then the next one, and what is owed stays 2.760.
    const relabel = db.prepare(`UPDATE loan_payments SET cuota = ? WHERE loan_account_id = ? AND cuota = ?`);
    relabel.run("prepago 2", loan, "4");
    try {
      const { payments, projection } = await page();
      const insurance = deptoLedgerForLoan(loan).find((r) => r.cuota === "3")!.total_seguros_uf!;
      const formula = (term: number) => computeMortgageScenarioPaymentUf(2760, term - 4 + 1, insurance, 0.05)!;
      expect(payments.next).toMatchObject({ cuota: "4", min_loan: formula(360) });
      const minimum = projection!.lines.find((l) => l.kind === "minimum")!;
      expect(minimum.payment_loan).toBe(formula(360));
      // The line's first cuota is that payment: what it pays down, the interest on what is owed, and the insurance.
      expect(2760 - minimum.payoff.path[1]!.balance_loan + 2760 * MONTH_AT_5 + insurance).toBeCloseTo(formula(360), 4);
      expect(projection!.terms.find((t) => t.term === 30)!.payment_loan).toBe(formula(360));
      expect(projection!.terms.find((t) => t.term === 10)!.payment_loan).toBe(formula(120));
      const item = mortgageUpcomingMonthsByLoan(today, "clp").find((l) => l.loanAccountId === loan)!.months[0]!.items[0]!;
      expect(item.cuota).toBe(4);
      expect(item.bounds_clp!.min).toBe(Math.round(formula(360) * ufProjector().ufOn(item.due_iso)));
    } finally {
      relabel.run("4", loan, "prepago 2");
      clearAggregationCache();
    }
  });

  it("a fixed payment shows the agreed amount alone: no minimum, a projection of one line, and no extra capital inside a cuota", async () => {
    if (skip) return;
    setLoanFields(loan, { payment_type: "fixed", agreed_payment_loan: 23.5 });
    try {
      const bundle = (await cachedAccountDetailBundle(loan, "clp", "monthly"))!;
      const g = bundle.depto_glance!;
      if (g.kind !== "mortgage") throw new Error("not the mortgage page");
      const p = g.mortgage.payments;
      // Cuotas 5 to 360, on the loan's day, down to nothing at the stated rate.
      expect(g.mortgage.projection).toMatchObject({ lines: [{ kind: "agreed" }], saving: null, terms: [] });
      const own = g.mortgage.projection!.lines[0]!;
      expect(own).toMatchObject({ payment_loan: 23.5, payment_pay: p.next!.agreed!.pay, payoff: { cuotas: 356 } });
      expect(own.payoff.path[1]!.date).toBe(p.next!.date);
      expect(own.payoff.end_date).toBe(`${addCalendarMonths(p.next!.date.slice(0, 7), 355)}-11`);
      expect(own.payoff.path.at(-1)!.balance_loan).toBe(0);
      expect(own.payoff.interest_loan).toBeCloseTo(356 * ((2760 * MONTH_AT_5) / (1 - (1 + MONTH_AT_5) ** -356)) - 2760, 5);
      setLoanFields(loan, { annual_rate: null });
      const noRate = (await cachedAccountDetailBundle(loan, "clp", "monthly"))!.depto_glance!;
      if (noRate.kind !== "mortgage") throw new Error("not the mortgage page");
      expect(noRate.mortgage.projection).toBeNull();
      expect(p.fixed_payment).toBe(true);
      expect(p.next).toMatchObject({ cuota: "5", min_loan: null, max_loan: null, min_share: null, agreed: { loan: 23.5, pay: expect.any(Number) } });
      const cuotas = p.rows.filter((r) => r.kind === "cuota");
      expect(cuotas.every((r) => r.min_loan == null && r.extra_loan == null && !r.bar.segments.some((s) => s.part === "extra"))).toBe(true);
      expect(cuotas[0]!.amortization_loan).toBeCloseTo(10, 3);
      // Only the prepago was paid above anything.
      expect(p.totals.extra_loan).toBeCloseTo(200, 3);
      expect(Object.keys(deptoPrepayBlockForBenchmark(loan, p.default_benchmark, "clp")!.rows)).toEqual(["prepago 1"]);
      const home = (await buildAccountDetailBundle(prop, "clp", "monthly"))!.depto_glance!;
      if (home.kind !== "property") throw new Error("not the property page");
      expect(home.property.cost!.kinds.map((k) => k.kind)).toEqual(["mortgage_carrying", "mortgage_amortization"]);
      const items = mortgageUpcomingMonthsByLoan(today, "clp").filter((l) => l.loanAccountId === loan).flatMap((l) => l.months.flatMap((m) => m.items));
      expect(items[0]).toMatchObject({ cuota: 5, bounds_clp: null, amount: Math.round(23.5 * ufProjector().ufOn(items[0]!.due_iso)) });
    } finally {
      setLoanFields(loan, { payment_type: "variable", agreed_payment_loan: null, annual_rate: 0.05 });
    }
  });

  it("a prepayment after the agreed payment was stated asks for the new one, and shows no figure until it is given", async () => {
    if (skip) return;
    const key = `mortgage-agreed-payment-outdated:${loan}`;
    const differsKey = loanFieldConditionKey(loan, "loan.agreed_payment");
    const open = () => openAppMessageKeys("mortgage-agreed-payment-outdated:");
    const page = async () => {
      const g = (await cachedAccountDetailBundle(loan, "clp", "monthly"))!.depto_glance!;
      if (g.kind !== "mortgage") throw new Error("not the mortgage page");
      return g.mortgage;
    };
    const asked = () => buildMortgageCompleteness().entries.find((e) => e.loan_account_id === loan)!.outdated_payment;
    const upcoming = () => mortgageUpcomingMonthsByLoan(today, "clp").filter((l) => l.loanAccountId === loan).flatMap((l) => l.months.flatMap((m) => m.items))[0]!;
    const state = (source: string, value: number, on: string) => {
      db.prepare(`DELETE FROM loan_field_statements WHERE loan_account_id = ? AND field = 'loan.agreed_payment' AND source = ?`).run(loan, source);
      db.prepare(
        `INSERT INTO loan_field_statements (loan_account_id, field, source, amount_minor, currency, stated_on) VALUES (?, 'loan.agreed_payment', ?, ?, 'uf', ?)`
      ).run(loan, source, toMinorIn(value, "uf"), on);
    };
    const before = addDaysIso(prepagoDate, -1);
    setLoanFields(loan, { payment_type: "fixed", agreed_payment_loan: 23.5 });
    try {
      const holds = await page();
      expect(asked()).toBeNull();
      expect(open()).toEqual([]);

      state("person", 23.5, before);
      settleLoanFieldConditions();
      expect(open()).toEqual([key]);
      const waits = await page();
      expect(waits.payments.next).toMatchObject({ cuota: "5", agreed: null });
      expect(waits.projection!.lines).toEqual([{ ...holds.projection!.lines[0]!, payment_loan: null, payment_pay: null, awaiting_since: prepagoDate }]);
      expect(upcoming()).toMatchObject({ cuota: 5, estimated: true });
      // The balance over the term's cuotas left at the stated rate, and the last cuota's insurance.
      const ask = asked()!;
      const insurance = deptoLedgerForLoan(loan).at(-1)!.total_seguros_uf!;
      const annuity = (2760 * MONTH_AT_5) / (1 - (1 + MONTH_AT_5) ** -356);
      expect(ask).toMatchObject({ stated: { value: 23.5, currency: "uf" }, stated_on: before, prepaid_on: prepagoDate, proposal: { cuotas: 356, balance: { value: 2760 } } });
      expect(ask.proposal!.payment.value).toBeCloseTo(annuity + insurance, 3);
      setLoanFields(loan, { annual_rate: null });
      expect(asked()).toMatchObject({ prepaid_on: prepagoDate, proposal: null });
      setLoanFields(loan, { annual_rate: 0.05 });

      // Other data typed answers nothing; the figure itself does.
      expect(open()).toEqual([key]);
      setLoanFields(loan, { agreed_payment_loan: ask.proposal!.payment.value });
      expect(open()).toEqual([]);
      expect(asked()).toBeNull();
      expect((await page()).projection!.lines[0]).toMatchObject({ payment_loan: ask.proposal!.payment.value, awaiting_since: null });

      // The same figure as before is an answer too, and the cached page follows it.
      state("person", 23.5, before);
      expect((await page()).projection!.lines[0]!.awaiting_since).toBe(prepagoDate);
      setLoanFields(loan, { agreed_payment_loan: 23.5 });
      expect((await page()).projection!.lines[0]).toMatchObject({ payment_loan: 23.5, awaiting_since: null });

      // The lender's word is read first, but not one from before the prepayment; and the two are not a difference.
      state("vitest_lender", 24, before);
      settleLoanFieldConditions();
      expect(loanTerms(loan)).toMatchObject({ agreed_payment: 23.5, agreed_payment_outdated_by: null });
      expect(openAppMessageKeys("mortgage-field-differs:")).toEqual([]);
      state("person", 23.5, before);
      settleLoanFieldConditions();
      expect(open()).toEqual([key]);
      // Stated on the prepayment's own day, it is the new one.
      state("vitest_lender", 21, prepagoDate);
      settleLoanFieldConditions();
      expect(open()).toEqual([]);
      expect(loanTerms(loan)).toMatchObject({ agreed_payment: 21, agreed_payment_outdated_by: null });

      // With every word from before the prepayment, the newest is the last cuota known.
      state("vitest_lender", 25, addDaysIso(before, -5));
      expect(asked()).toMatchObject({ stated: { value: 23.5 }, stated_on: before });

      // Two words on one cuota are a difference, told again when the prepayment that parted them is taken back.
      const differs = () => openAppMessageKeys("mortgage-field-differs:");
      const lenderSays = (days: number) => {
        state("vitest_lender", 21, addDaysIso(prepagoDate, days));
        settleLoanFieldConditions();
      };
      state("person", 23.5, prepagoDate);
      lenderSays(1);
      lenderSays(2);
      expect(loanTerms(loan).agreed_payment).toBe(21);
      expect(differs()).toEqual([differsKey]);
      state("person", 23.5, before);
      settleLoanFieldConditions();
      expect(differs()).toEqual([]);
      const relabel = db.prepare(`UPDATE loan_payments SET cuota = ? WHERE loan_account_id = ? AND cuota = ?`);
      relabel.run("99", loan, "prepago 1");
      try {
        lenderSays(3);
        lenderSays(4);
        expect(differs()).toEqual([differsKey]);
        // A person's word alone, with no prepayment after it, holds again.
        dropLenderFields(loan, "vitest_lender");
        settleLoanFieldConditions();
        expect(open()).toEqual([]);
        expect(asked()).toBeNull();
      } finally {
        relabel.run("prepago 1", loan, "99");
      }
      settleLoanFieldConditions();
      expect(open()).toEqual([key]);
      // A variable payment has no agreed one to ask for.
      setLoanFields(loan, { payment_type: "variable" });
      expect(open()).toEqual([]);
      expect(asked()).toBeNull();
    } finally {
      dropLenderFields(loan, "vitest_lender");
      setLoanFields(loan, { payment_type: "variable", agreed_payment_loan: null, annual_rate: 0.05 });
      db.prepare(`DELETE FROM app_messages WHERE condition_key IN (?, ?)`).run(key, differsKey);
      db.prepare(`DELETE FROM identity_check_streaks WHERE condition_key = ?`).run(differsKey);
    }
  });

  it("is null on any other account", async () => {
    const other = db.prepare(`SELECT a.id FROM accounts a JOIN asset_groups g ON g.id = a.asset_group_id WHERE g.slug LIKE 'cash_eqs%' LIMIT 1`).get() as
      | { id: number }
      | undefined;
    if (!other) throw new Error("test DB has no cash account");
    expect(buildDeptoGlanceForAccount(other.id, { unit: "clp", mortgageLedger: { account_id: other.id, has_sheet_rows: false, meta: null, rows: [], card_matches: [], card_lines_without_payment: [] }, row: null, perf: null })).toBeNull();
  });
});
