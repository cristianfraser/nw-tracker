import { afterAll, describe, expect, it } from "vitest";
import { employmentPayslipsKind, payrollParametersKind, type ClPayslip } from "nw-tracker-contracts";
import { db } from "./db.js";
import { igcTax, iuscTax } from "./legalParameters.js";
import { PayslipPrefillError, regimePrefillFromLatestPayslip, regimePrefillFromPayslip } from "./incomeRegimes.js";
import { applyPayrollParameters, loadPayrollParameters, type PayrollParametersRow } from "./payrollParametersApply.js";
import { buildPayslipChecks } from "./payslipChecks.js";
import { applyEmploymentPayslips } from "./payslipsApply.js";
import { RegimeSimulationError, simulatePayslip, type SimulatedRegime, type SimulatedSegment } from "./simulatedPayslip.js";

const PARAMS: PayrollParametersRow = {
  period_month: "2026-06",
  uf: 40_000,
  utm: 70_000,
  pension_cap_uf: 87.8,
  unemployment_cap_uf: 131.9,
  afp_employer_rate: 1,
  afc_worker_rate: 0.6,
  afc_employer_rate: 2.4,
  afp_worker_rates: { uno: 10.49 },
  minimum_wage: 539_000,
};

const REGIME: SimulatedRegime = {
  contract_type: "indefinite",
  base_salary: 1_000_000,
  currency: "clp",
  gratification: "none",
  pension_fund: "uno",
  health_plan_amount: null,
  health_plan_currency: null,
  lines: [],
};

const simulate = (regime: Partial<SimulatedRegime>, periodMonth = "2026-06", daysPaid = 30, params: PayrollParametersRow = PARAMS) =>
  simulatePayslip({
    segments: [{ regimeId: null, regime: { ...REGIME, ...regime }, daysPaid }],
    periodMonth,
    payDay: `${periodMonth}-30`,
    params,
    minimumWage: params.minimum_wage,
    ufClp: 40_000,
  });

/** One employer's month made of several regimes (segments in start order). */
const simulateSegments = (segments: { regime: Partial<SimulatedRegime>; days: number; id?: number }[], params: PayrollParametersRow = PARAMS) =>
  simulatePayslip({
    segments: segments.map((seg): SimulatedSegment => ({ regimeId: seg.id ?? null, regime: { ...REGIME, ...seg.regime }, daysPaid: seg.days })),
    periodMonth: "2026-06",
    payDay: "2026-06-30",
    params,
    minimumWage: params.minimum_wage,
    ufClp: 40_000,
  });

const amounts = (p: ReturnType<typeof simulate>) => p.lines.map((l) => [l.kind, l.amount]);

describe("simulated payslip", () => {
  it("an uncapped base: AFP at the fund's rate, the legal 7 %, unemployment, no tax under 13,5 UTM", () => {
    const p = simulate({});
    expect(amounts(p)).toEqual([
      ["base_salary", 1_000_000],
      ["pension", 104_900],
      ["health", 70_000],
      ["unemployment", 6_000],
      ["income_tax", 0],
    ]);
    expect(p).toMatchObject({ gross: 1_000_000, deductions: 180_900, net: 819_100, pay_day: "2026-06-30", days_paid: 30 });
    expect(p.segments).toEqual([{ regime_id: null, contract_type: "indefinite", days_paid: 30 }]);
    // AFP commission 4.900 + health 70.000 are spending; the mandatory 10 % and unemployment are payroll savings.
    expect(p).toMatchObject({ expense_deductions: 74_900, payroll_savings: 106_000, voluntary_savings: 0 });
  });

  it("a fixed-term contract pays no unemployment insurance", () => {
    const p = simulate({ contract_type: "fixed_term" });
    expect(p.lines.some((l) => l.kind === "unemployment")).toBe(false);
    expect(p).toMatchObject({ deductions: 174_900, net: 825_100, payroll_savings: 100_000 });
  });

  it("the legal gratification is 25 % of the base below its cap", () => {
    const p = simulate({ base_salary: 500_000, gratification: "legal" });
    expect(p.lines.find((l) => l.kind === "gratification")).toMatchObject({ amount: 125_000, taxable: true, label: "Gratificación legal" });
  });

  it("a capped base with the gratification cap, an Isapre plan above 7 %, extra lines and an APV", () => {
    const p = simulate({
      base_salary: 4_000_000,
      gratification: "legal",
      health_plan_amount: 7,
      health_plan_currency: "uf",
      lines: [
        { side: "haber", kind: "bonus", taxable: true, label: "Bono", amount: 100_000, currency: "clp" },
        { side: "haber", kind: "allowance", taxable: false, label: "Colación", amount: 80_000, currency: "clp" },
        { side: "descuento", kind: "voluntary_pension", taxable: null, label: "APV", amount: 50_000, currency: "clp" },
        { side: "descuento", kind: "life_insurance", taxable: null, label: "Seguro vida", amount: 10_000, currency: "clp" },
      ],
    });
    // Gratification: min(1.000.000, round(4,75 × 539.000 / 12)) = 213.354. Taxable pay 4.313.354,
    // capped at round(87,8 × 40.000) = 3.512.000. Plan 7 UF = 280.000, 34.160 above the 7 %.
    // Tax on 4.313.354 − 368.409 − 245.840 − 25.880 = 3.673.225 (52,47 UTM): × 13,5 % − 4,49 UTM.
    expect(amounts(p)).toEqual([
      ["base_salary", 4_000_000],
      ["gratification", 213_354],
      ["bonus", 100_000],
      ["allowance", 80_000],
      ["pension", 368_409],
      ["health", 245_840],
      ["health_additional", 34_160],
      ["unemployment", 25_880],
      ["income_tax", 181_585],
      ["voluntary_pension", 50_000],
      ["life_insurance", 10_000],
    ]);
    expect(p).toMatchObject({ gross: 4_393_354, deductions: 915_874, net: 3_477_480 });
    // Commission 368.409 − 351.200, health, the top-up, tax and life insurance; 10 % + AFC; the APV.
    expect(p).toMatchObject({ expense_deductions: 488_794, payroll_savings: 377_080, voluntary_savings: 50_000 });
  });

  it("7 of 30 days: earnings and the Isapre plan prorated, an APV not", () => {
    const p = simulate(
      {
        gratification: "legal",
        health_plan_amount: 5,
        health_plan_currency: "uf",
        lines: [
          { side: "haber", kind: "bonus", taxable: true, label: "Bono", amount: 30_000, currency: "clp" },
          { side: "descuento", kind: "voluntary_pension", taxable: null, label: "APV", amount: 20_000, currency: "clp" },
        ],
      },
      "2026-06",
      7
    );
    // Base round(1.000.000 × 7/30) = 233.333; gratification round(233.333 × 25 %) = 58.333 (below
    // the full monthly cap 213.354); bonus 7.000. Taxable 298.666 (under the cap in UF).
    // AFP 31.330; 7 % 20.907; plan round(5 UF × 40.000 × 7/30) = 46.667 → top-up 25.760; AFC 1.792;
    // tax on 298.666 − 31.330 − 20.907 − 1.792 = 244.637 (under 13,5 UTM): 0; APV 20.000 as declared.
    expect(amounts(p)).toEqual([
      ["base_salary", 233_333],
      ["gratification", 58_333],
      ["bonus", 7_000],
      ["pension", 31_330],
      ["health", 20_907],
      ["health_additional", 25_760],
      ["unemployment", 1_792],
      ["income_tax", 0],
      ["voluntary_pension", 20_000],
    ]);
    expect(p).toMatchObject({ days_paid: 7, gross: 298_666, deductions: 99_789, net: 198_877 });
    // Commission 31.330 − 29.867, health and top-up; 10 % + AFC; the APV.
    expect(p).toMatchObject({ expense_deductions: 48_130, payroll_savings: 31_659, voluntary_savings: 20_000 });
  });

  it("24 of 30 days: earnings × 0,8, the full gratification cap, the plan × 0,8", () => {
    const p = simulate(
      {
        base_salary: 4_000_000,
        gratification: "legal",
        health_plan_amount: 8,
        health_plan_currency: "uf",
        lines: [{ side: "haber", kind: "allowance", taxable: false, label: "Colación", amount: 100_000, currency: "clp" }],
      },
      "2026-06",
      24
    );
    const line = (kind: string) => p.lines.find((l) => l.kind === kind)?.amount;
    expect(line("base_salary")).toBe(3_200_000);
    expect(line("allowance")).toBe(80_000);
    // round(3.200.000 × 25 %) = 800.000 exceeds the full monthly cap round(4,75 × 539.000 / 12) = 213.354.
    expect(line("gratification")).toBe(213_354);
    // Total health = round(8 UF × 40.000 × 24/30) = 256.000: the 7 % of 3.413.354 = 238.935, the top-up the rest.
    expect(line("health")).toBe(238_935);
    expect(line("health_additional")).toBe(17_065);
    expect(p).toMatchObject({ days_paid: 24, gross: 3_493_354 });
  });

  it("7 of 30 days with the gratification below its cap", () => {
    const p = simulate({ base_salary: 500_000, gratification: "legal" }, "2026-06", 7);
    // Base round(500.000 × 7/30) = 116.667; 25 % = 29.167 < the monthly cap 213.354.
    expect(amounts(p).slice(0, 2)).toEqual([
      ["base_salary", 116_667],
      ["gratification", 29_167],
    ]);
    expect(p.gross).toBe(145_834);
  });

  it("refuses a day count outside 1–30", () => {
    expect(() => simulate({}, "2026-06", 0)).toThrow(/days paid/);
    expect(() => simulate({}, "2026-06", 31)).toThrow(/days paid/);
  });

  it("the gratification cap reads the minimum wage it is handed", () => {
    // round(4,75 × 553.553 / 12) = 219.115.
    const p = simulate({ base_salary: 4_000_000, gratification: "legal" }, "2026-09", 30, { ...PARAMS, minimum_wage: 553_553 });
    expect(p.lines.find((l) => l.kind === "gratification")?.amount).toBe(219_115);
  });

  it("no minimum wage on file: a legal gratification is a no_minimum_wage simulation error; a payslip without one needs none", () => {
    const none = { ...PARAMS, minimum_wage: null };
    expect(() => simulate({ gratification: "legal" }, "2026-06", 30, none)).toThrow(RegimeSimulationError);
    expect(() => simulate({ gratification: "legal" }, "2026-06", 30, none)).toThrow(expect.objectContaining({ code: "no_minimum_wage" }));
    expect(simulate({ gratification: "none" }, "2026-06", 30, none).net).toBe(819_100);
  });

  it("one employer's fixed term of 7 days then an indefinite contract of 23 days, same salary: one payslip of the month", () => {
    const fixed = { contract_type: "fixed_term" as const, base_salary: 4_000_000, gratification: "legal" as const };
    const p = simulateSegments([
      { id: 11, regime: fixed, days: 7 },
      { id: 12, regime: { ...fixed, contract_type: "indefinite" }, days: 23 },
    ]);
    // Base round(4.000.000 × 7/30) + round(4.000.000 × 23/30) = 933.333 + 3.066.667 = 4.000.000, one line.
    // Gratification once: min(1.000.000, the full cap 213.354). Taxable 4.213.354, capped once at
    // 3.512.000: AFP 368.409, 7 % 245.840. Unemployment on the indefinite share only:
    // round(4.213.354 × 23/30) = 3.230.238 × 0,6 % = 19.381. Tax once on the month's totals:
    // 4.213.354 − 368.409 − 245.840 − 19.381 = 3.579.724 (51,14 UTM): × 13,5 % − 4,49 UTM = 168.963.
    expect(amounts(p)).toEqual([
      ["base_salary", 4_000_000],
      ["gratification", 213_354],
      ["pension", 368_409],
      ["health", 245_840],
      ["unemployment", 19_381],
      ["income_tax", 168_963],
    ]);
    expect(p.lines.filter((l) => l.kind === "base_salary")).toHaveLength(1);
    expect(p).toMatchObject({ days_paid: 30, gross: 4_213_354, deductions: 802_593, net: 3_410_761 });
    expect(p.segments).toEqual([
      { regime_id: 11, contract_type: "fixed_term", days_paid: 7 },
      { regime_id: 12, contract_type: "indefinite", days_paid: 23 },
    ]);
    // Earnings, gratification, AFP and health are a single full-month regime's; the tax is the
    // month's totals' (not two partial payslips' taxes, which fall in lower brackets).
    const whole = simulate({ base_salary: 4_000_000, gratification: "legal" });
    for (const kind of ["base_salary", "gratification", "pension", "health"]) {
      expect(p.lines.find((l) => l.kind === kind)?.amount, kind).toBe(whole.lines.find((l) => l.kind === kind)?.amount);
    }
    expect(p.lines.find((l) => l.kind === "income_tax")!.amount).toBe(Math.round(iuscTax(4_213_354 - 368_409 - 245_840 - 19_381, 70_000, 2026)));
    const apart = simulate(fixed, "2026-06", 7).lines.find((l) => l.kind === "income_tax")!.amount +
      simulate({ ...fixed, contract_type: "indefinite" }, "2026-06", 23).lines.find((l) => l.kind === "income_tax")!.amount;
    expect(apart).toBeLessThan(168_963);
  });

  it("a split with different salaries, plans, lines and funds: earnings per segment, one gratification, the last fund and descuentos", () => {
    const params = { ...PARAMS, afp_worker_rates: { uno: 10.49, modelo: 10.58 } };
    const p = simulateSegments(
      [
        {
          days: 7,
          regime: {
            contract_type: "fixed_term",
            base_salary: 1_200_000,
            gratification: "legal",
            pension_fund: "uno",
            health_plan_amount: 4,
            health_plan_currency: "uf",
            lines: [
              { side: "haber", kind: "allowance", taxable: false, label: "Colación", amount: 60_000, currency: "clp" },
              { side: "descuento", kind: "voluntary_pension", taxable: null, label: "APV", amount: 10_000, currency: "clp" },
            ],
          },
        },
        {
          days: 23,
          regime: {
            contract_type: "indefinite",
            base_salary: 1_500_000,
            gratification: "none",
            pension_fund: "modelo",
            health_plan_amount: 3,
            health_plan_currency: "uf",
            lines: [
              { side: "haber", kind: "allowance", taxable: false, label: "Colación", amount: 60_000, currency: "clp" },
              { side: "haber", kind: "bonus", taxable: true, label: "Bono", amount: 30_000, currency: "clp" },
              { side: "descuento", kind: "life_insurance", taxable: null, label: "Seguro vida", amount: 8_000, currency: "clp" },
            ],
          },
        },
      ],
      params
    );
    // Base 280.000 + 1.150.000; gratification 25 % of the legal segment's 280.000 = 70.000; Colación
    // 14.000 + 46.000 in one line; Bono 23.000. Taxable 1.523.000 (under the cap). AFP at modelo's
    // 10,58 % (the contract at pay day) = 161.133; 7 % 106.610; plans round(4 UF × 7/30) = 37.333 +
    // round(3 UF × 23/30) = 92.000 = 129.333 → top-up 22.723; AFC round(1.523.000 × 23/30) =
    // 1.167.633 × 0,6 % = 7.006; tax on 1.523.000 − 161.133 − 106.610 − 7.006 = 1.248.251 (17,83 UTM):
    // × 4 % − 0,54 UTM = 12.130. Descuentos: the last segment's life insurance only (the APV ended with its contract).
    expect(p.lines.map((l) => [l.kind, l.label, l.amount, l.taxable])).toEqual([
      ["base_salary", "Sueldo base", 1_430_000, true],
      ["gratification", "Gratificación legal", 70_000, true],
      ["allowance", "Colación", 60_000, false],
      ["bonus", "Bono", 23_000, true],
      ["pension", "AFP", 161_133, undefined],
      ["health", "Cotización salud", 106_610, undefined],
      ["health_additional", "Adicional Isapre", 22_723, undefined],
      ["unemployment", "Seguro de cesantía", 7_006, undefined],
      ["income_tax", "Impuesto único", 12_130, undefined],
      ["life_insurance", "Seguro vida", 8_000, undefined],
    ]);
    expect(p).toMatchObject({ days_paid: 30, gross: 1_583_000, deductions: 317_602, net: 1_265_398 });
    // 10 % = 152.300 + AFC 7.006 saved; commission 8.833, health, top-up, tax and life insurance spent.
    expect(p).toMatchObject({ payroll_savings: 159_306, expense_deductions: 158_296, voluntary_savings: 0 });
  });

  it("one unchanged salary split 7 + 23 is its full-month figure to the peso (base, each haber line, the plan)", () => {
    const value = {
      base_salary: 1_000_005,
      health_plan_amount: 123_457,
      health_plan_currency: "clp",
      lines: [{ side: "haber" as const, kind: "allowance" as const, taxable: false, label: "Colación", amount: 33_335, currency: "clp" }],
    };
    // Rounded per segment the base would read round(233.334,5) + round(766.670,5) = 1.000.006.
    const split = simulateSegments([
      { regime: value, days: 7 },
      { regime: value, days: 23 },
    ]);
    const whole = simulate(value);
    expect(split.lines).toEqual(whole.lines);
    expect(split.lines.find((l) => l.kind === "base_salary")?.amount).toBe(1_000_005);
    expect(split.lines.find((l) => l.kind === "allowance")?.amount).toBe(33_335);
    expect(split.net).toBe(whole.net);
    // A changed salary is rounded per segment: round(1.000.005 × 7/30) + round(1.200.001 × 23/30).
    const raised = simulateSegments([
      { regime: value, days: 7 },
      { regime: { ...value, base_salary: 1_200_001 }, days: 23 },
    ]);
    expect(raised.lines.find((l) => l.kind === "base_salary")?.amount).toBe(233_335 + 920_001);
  });

  it("refuses segments paying more than the 30-day month", () => {
    expect(() => simulateSegments([{ regime: {}, days: 10 }, { regime: {}, days: 21 }])).toThrow(/31 days/);
    expect(() => simulateSegments([])).toThrow(/no segment/);
  });

  it("refuses a salary in another currency and an AFP without a published rate, as a simulation error", () => {
    expect(() => simulate({ currency: "usd" })).toThrow(RegimeSimulationError);
    expect(() => simulate({ currency: "usd" })).toThrow(expect.objectContaining({ code: "unsupported_currency" }));
    expect(() => simulate({ pension_fund: "habitat" })).toThrow(expect.objectContaining({ code: "no_pension_rate" }));
    expect(() => simulate({ currency: "usd" })).toThrow(/only pesos/);
    expect(() => simulate({ pension_fund: "habitat" })).toThrow(RegimeSimulationError);
    expect(() => simulate({ pension_fund: "habitat" })).toThrow(/no habitat rate/);
  });
});

// A real payslip (synthetic) that follows the law: the regime read off it simulates it line for line,
// and the payslip checks expect exactly those figures.
const MONTH = "2098-03";
const DOC = "vitest-simulated-payslip/2098-03.pdf";
const LAW = {
  period_month: MONTH,
  document: "2098-03.pdf",
  uf: 40_000,
  utm: 70_000,
  pension_cap_uf: 80,
  unemployment_cap_uf: 120,
  afp_worker_rates: { uno: 10.46 },
  afp_employer_rate: 0.1,
  afc_worker_rate: 0.6,
  afc_employer_rate: 2.4,
};

function lawfulPayslip(): ClPayslip {
  // Taxable pay 3.380.000 capped at 3.200.000; plan 6 UF = 240.000; AFC on 3.380.000.
  const tax = Math.round(igcTax(3_380_000 - 334_720 - 224_000 - 20_280, 70_000, 2099));
  const lines: ClPayslip["lines"] = [
    { position: 0, side: "haber", section: "imponible", label: "Sueldo Base", amount: 3_280_000 },
    { position: 1, side: "haber", section: "imponible", label: "Bono", amount: 100_000 },
    { position: 2, side: "haber", section: "no_imponible", label: "Asig. Colación", amount: 50_000 },
    { position: 3, side: "descuento", section: null, label: "Descuento AFP", amount: 334_720 },
    { position: 4, side: "descuento", section: null, label: "Cotizacion Salud", amount: 224_000 },
    { position: 5, side: "descuento", section: null, label: "Cotizacion Adicional Isapre", amount: 16_000 },
    { position: 6, side: "descuento", section: null, label: "Seguro de Desempleo", amount: 20_280 },
    { position: 7, side: "descuento", section: null, label: "Impuesto Unico", amount: tax },
    { position: 8, side: "descuento", section: null, label: "APV", amount: 30_000 },
    { position: 9, side: "descuento", section: null, label: "Seguro Vida", amount: 5_000 },
  ];
  const haberes = 3_430_000;
  const descuentos = 334_720 + 240_000 + 20_280 + tax + 35_000;
  return {
    jurisdiction: "cl",
    pay_period: "monthly",
    document: DOC,
    period_month: MONTH,
    employer: { name: "VITEST SIMULADO SPA", rut: "77.999.888-1" },
    pay_period_label: null,
    kind: "salary",
    pension_fund: "uno",
    earnings: { base_salary: 3_280_000, meal_allowance: 50_000, transport_allowance: null, bonus: 100_000, taxable_total: 3_200_000, non_taxable_total: 50_000, total: haberes },
    deductions: { pension: 334_720, health: 240_000, income_tax: tax, unemployment_insurance: 20_280, voluntary_pension: 30_000, other: 5_000, total: descuentos },
    net_pay: haberes - descuentos,
    lines,
    indices: { uf: 40_000, utm: 70_000, pension_cap_uf: 80, unemployment_cap_uf: 120 },
  };
}

describe("a regime read off a real payslip simulates it", () => {
  afterAll(() => {
    // The import writes the payslip row and its lines (cascade) and, when a credit pays it, a link on
    // that row only; the parameters' AFP rates cascade from their month.
    const ids = (db.prepare(`SELECT id FROM payroll_work_earnings WHERE source_pdf LIKE 'vitest-simulated-payslip/%'`).all() as { id: number }[]).map((r) => r.id);
    db.prepare(`DELETE FROM payroll_work_earnings WHERE source_pdf LIKE 'vitest-simulated-payslip/%'`).run();
    db.prepare(`DELETE FROM payroll_parameters WHERE period_month = ?`).run(MONTH);
    for (const id of ids) expect(db.prepare(`SELECT COUNT(*) AS n FROM payslip_lines WHERE payslip_id = ?`).get(id)).toEqual({ n: 0 });
    expect(db.prepare(`SELECT COUNT(*) AS n FROM payroll_afp_rates WHERE period_month = ?`).get(MONTH)).toEqual({ n: 0 });
  });

  it("reproduces every printed line and the figures the payslip checks expect", () => {
    applyPayrollParameters(payrollParametersKind.payload.parse({ months: [LAW] }));
    const applied = applyEmploymentPayslips(employmentPayslipsKind.payload.parse({ parser_version: "v", payslips: [lawfulPayslip()] }));
    // No credit of 2098 pays it: nothing beyond the payslip and its lines is written.
    expect(applied).toMatchObject({ linked: 0, links: [] });
    const id = (db.prepare(`SELECT id FROM payroll_work_earnings WHERE source_pdf = ?`).get(DOC) as { id: number }).id;

    const prefill = regimePrefillFromPayslip(id);
    expect(prefill).toMatchObject({
      employer_name: "VITEST SIMULADO SPA",
      employer_rut: "77.999.888-1",
      starts_on: "2098-03-01",
      contract_type: "indefinite",
      base_salary: 3_280_000,
      gratification: "none",
      pension_fund: "uno",
      health_plan_amount: 6,
      health_plan_currency: "uf",
    });
    expect(prefill.lines.map((l) => [l.side, l.kind, l.taxable, l.amount])).toEqual([
      ["haber", "bonus", true, 100_000],
      ["haber", "allowance", false, 50_000],
      ["descuento", "voluntary_pension", null, 30_000],
      ["descuento", "life_insurance", null, 5_000],
    ]);
    // The newest peso salary payslip on file is this one.
    expect(regimePrefillFromLatestPayslip()).toEqual(prefill);

    const params = loadPayrollParameters().get(MONTH)!;
    const simulated = simulatePayslip({
      segments: [{ regimeId: null, regime: { ...prefill, pension_fund: prefill.pension_fund! }, daysPaid: 30 }],
      periodMonth: MONTH,
      payDay: "2098-03-31",
      params,
      minimumWage: null,
      ufClp: params.uf,
    });
    const printed = lawfulPayslip();
    expect(simulated.lines.map((l) => [l.side, l.amount]).sort()).toEqual(printed.lines.map((l) => [l.side, l.amount]).sort());
    expect(simulated.net).toBe(printed.net_pay);

    const checks = buildPayslipChecks().find((c) => c.payslip_id === id)!;
    expect(checks.differences).toEqual([]);
    const expected = Object.fromEntries(checks.checks.map((c) => [c.check, c.expected]));
    const line = (kind: string) => simulated.lines.filter((l) => l.kind === kind).reduce((s, l) => s + l.amount, 0);
    expect(expected).toMatchObject({
      taxable_base: 3_200_000,
      pension: line("pension"),
      health_minimum: line("health"),
      unemployment: line("unemployment"),
      income_tax: line("income_tax"),
    });
  });
});

describe("a payslip that cannot be read as a regime", () => {
  const BROKEN = "vitest-simulated-payslip/2098-04-broken.pdf";
  afterAll(() => {
    db.prepare(`DELETE FROM payroll_work_earnings WHERE source_pdf = ?`).run(BROKEN);
  });

  it("is a prefill error, not a crash: no base-salary line", () => {
    const id = Number(
      db
        .prepare(`INSERT INTO payroll_work_earnings (period_month, employer_name, earning_type, liquido_minor, source_pdf) VALUES ('2098-04', 'VITEST ROTO SPA', 'salary', 100000, ?)`)
        .run(BROKEN).lastInsertRowid
    );
    db.prepare(`INSERT INTO payslip_lines (payslip_id, position, side, section, label, amount_minor, kind) VALUES (?, 0, 'haber', 'imponible', 'Bono', 100000, 'bonus')`).run(id);
    expect(() => regimePrefillFromPayslip(id)).toThrow(PayslipPrefillError);
    expect(() => regimePrefillFromPayslip(id)).toThrow(expect.objectContaining({ code: "no_base_salary" }));
  });
});

describe("payroll parameters' minimum wage", () => {
  const M = "2098-07";
  const month = (minimum_wage?: number) => ({
    period_month: M,
    document: `${M}.pdf`,
    uf: 40_000,
    utm: 70_000,
    pension_cap_uf: 80,
    unemployment_cap_uf: 120,
    afp_worker_rates: { uno: 10.46 },
    afp_employer_rate: 0.1,
    afc_worker_rate: 0.6,
    afc_employer_rate: 2.4,
    ...(minimum_wage == null ? {} : { minimum_wage }),
  });
  afterAll(() => {
    db.prepare(`DELETE FROM payroll_parameters WHERE period_month = ?`).run(M);
  });

  it("is stored, added to a month stored without it, and kept by a resend that does not carry it", () => {
    expect(applyPayrollParameters(payrollParametersKind.payload.parse({ months: [month()] })).added).toEqual([M]);
    expect(loadPayrollParameters().get(M)!.minimum_wage).toBeNull();
    // A month read again with the field: the row gains it.
    expect(applyPayrollParameters(payrollParametersKind.payload.parse({ months: [month(553_553)] })).changed).toEqual([`${M}: minimum_wage — → 553553`]);
    expect(loadPayrollParameters().get(M)!.minimum_wage).toBe(553_553);
    // An older reader's payload (no field) leaves it.
    expect(applyPayrollParameters(payrollParametersKind.payload.parse({ months: [month()] })).changed).toEqual([]);
    expect(loadPayrollParameters().get(M)!.minimum_wage).toBe(553_553);
    expect(() => payrollParametersKind.payload.parse({ months: [month(553_553.5)] })).toThrow();
  });
});
