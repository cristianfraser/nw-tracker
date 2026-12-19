import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import express from "express";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { payrollParametersKind } from "nw-tracker-contracts";
import { salaryEvents } from "./calendar/calendarEvents.js";
import { cacheKeyFlowsInputs, cacheKeyFlowsOverview } from "./cacheFamilies.js";
import { aggregationCacheHasForTest, clearAggregationCache, ensureCacheFresh, getAggregationCached } from "./cacheRegistry.js";
import { db } from "./db.js";
import { currentMonthIncomeProjection, type ClIncomeProjectionItem, type IncomeProjectionItem, type ProjectionIncomeLine } from "./incomeProjection.js";
import {
  activeRegimesForMonth,
  createIncomeRegime,
  deleteIncomeRegime,
  expectedPayDay,
  getIncomeRegime,
  groupExpectedPayDay,
  payrollMinimumWageForMonth,
  payslipGroupsForMonth,
  regimeDaysPaid,
  regimeDisplayName,
  listIncomeRegimes,
  regimeMonthSimulation,
  regimePaysMonth,
  simulatePayslipGroup,
  updateIncomeRegime,
  type ClIncomeRegime,
  type ClIncomeRegimeInput,
  type UsIncomeRegimeInput,
} from "./incomeRegimes.js";
import { InputError } from "./inputError.js";
import { employmentPayslipsKind } from "nw-tracker-contracts";
import { applyEmploymentPayslips } from "./payslipsApply.js";
import { overrideFxDaily } from "./test/fxDailyFixture.js";
import { emptyUsPayrollYtd, simulateUsPayStub, type SimulatedUsPayStub } from "./usSimulatedPayStub.js";
import { applyPayrollParameters, type PayrollParametersRow } from "./payrollParametersApply.js";
import { registerIncomeRegimeRoutes } from "./routes/incomeRegimes.js";
import { RegimeSimulationError } from "./simulatedPayslip.js";

// Far-future months of the Vitest person's database: June 2097 ends on a Sunday, so its pay day is Friday the 28th.
const PARAMS_MONTH = "2097-05";
const MONTH = "2097-06";
const PAY_DAY = "2097-06-28";
const EMPLOYER = "VITEST REGIMEN SPA";
const PAYSLIP_DOC = "vitest-income-regimes/2097-06.pdf";

const BASE: ClIncomeRegimeInput = {
  jurisdiction: "cl",
  employer_name: EMPLOYER,
  employer_rut: null,
  starts_on: "2097-01-01",
  contract_type: "indefinite",
  base_salary: 1_000_000,
  currency: "clp",
  gratification: "none",
  pension_fund: "uno",
};

/** A US W-2 regime (docs/history/us-income-regime-plan.md): the EIN written without its dash, normalized on save. */
const US: UsIncomeRegimeInput = {
  jurisdiction: "us",
  employer_name: `${EMPLOYER} US`,
  employer_rut: "890000001",
  starts_on: "2097-01-05",
  pay_anchor_date: "2097-01-16",
  base_salary: 130_000,
  currency: "usd",
  us_elections: { w4_filing_status: "single", retirement_401k_rate: 0.06, employer_match_rate: 0.04, medical: 100, dental_vision: 10, hsa: 50 },
};

/** The same job in 2025, a year the US law table lists: Fridays every 14 days from January 3 (July 4 among them). */
const US_2025: UsIncomeRegimeInput = {
  ...US,
  employer_name: `${EMPLOYER} TX`,
  employer_rut: "89-0000003",
  starts_on: "2025-01-01",
  pay_anchor_date: "2025-01-03",
};

/** July 2025's two pays of `US_2025` with nothing on file: July 4 lands on the 3rd, then the 18th. */
function stubs2025(): { first: SimulatedUsPayStub; second: SimulatedUsPayStub } {
  const e = US_2025.us_elections;
  const elections = {
    w4: e.w4_filing_status,
    retirement401kRate: e.retirement_401k_rate,
    employerMatchRate: e.employer_match_rate,
    medical: e.medical,
    dentalVision: e.dental_vision,
    hsa: e.hsa,
  };
  const first = simulateUsPayStub({ payDate: "2025-07-03", frequency: "biweekly", annualSalary: US_2025.base_salary, supplemental: 0, elections, ytd: emptyUsPayrollYtd(2025) });
  const second = simulateUsPayStub({ payDate: "2025-07-18", frequency: "biweekly", annualSalary: US_2025.base_salary, supplemental: 0, elections, ytd: first.ytd });
  return { first, second };
}

const electionRows = (regimeId: number) =>
  (db.prepare(`SELECT COUNT(*) AS n FROM income_regime_us_elections WHERE regime_id = ?`).get(regimeId) as { n: number }).n;

const regime = (over: Partial<ClIncomeRegimeInput> = {}) => createIncomeRegime({ ...BASE, ...over });

/** One stored regime alone as its month's payslip. */
const simulateAlone = (r: ClIncomeRegime, month: string) => simulatePayslipGroup({ regimes: [r], days: [regimeDaysPaid(r, month)] }, month);

function inputError(fn: () => unknown): InputError {
  try {
    fn();
  } catch (e) {
    if (e instanceof InputError) return e;
    throw e;
  }
  throw new Error("expected an InputError");
}

function cleanup() {
  db.prepare(`DELETE FROM income_regimes WHERE employer_name LIKE 'VITEST REGIMEN%'`).run();
  db.prepare(`DELETE FROM payroll_work_earnings WHERE source_pdf LIKE 'vitest-income-regimes/%'`).run();
}

beforeAll(() => {
  applyPayrollParameters(
    payrollParametersKind.payload.parse({
      months: [
        {
          period_month: PARAMS_MONTH,
          document: `${PARAMS_MONTH}.pdf`,
          uf: 40_000,
          utm: 70_000,
          pension_cap_uf: 80,
          unemployment_cap_uf: 120,
          afp_worker_rates: { uno: 10.49 },
          afp_employer_rate: 0.1,
          afc_worker_rate: 0.6,
          afc_employer_rate: 2.4,
        },
      ],
    })
  );
});

beforeEach(cleanup);

afterAll(() => {
  cleanup();
  db.prepare(`DELETE FROM payroll_afp_rates WHERE period_month = ?`).run(PARAMS_MONTH);
  db.prepare(`DELETE FROM payroll_parameters WHERE period_month = ?`).run(PARAMS_MONTH);
  clearAggregationCache();
});

describe("income regime store", () => {
  it("creates, reads, replaces the lines whole and deletes", () => {
    const r = regime({
      employer_rut: " 77.111.222-3 ",
      pension_fund: " UNO ",
      health_plan_amount: 5,
      health_plan_currency: "uf",
      lines: [
        { side: "haber", kind: "allowance", taxable: false, label: " Colación ", amount: 60_000, currency: "clp" },
        { side: "descuento", kind: "voluntary_pension", label: "APV", amount: 20_000, currency: "clp" },
      ],
    });
    expect(r).toMatchObject({ employer_rut: "77.111.222-3", pension_fund: "uno", pay_period: "monthly", pay_day_rule: "last_business_day", ends_on: null });
    expect(r.lines).toEqual([
      { position: 0, side: "haber", kind: "allowance", taxable: false, label: "Colación", amount: 60_000, currency: "clp" },
      { position: 1, side: "descuento", kind: "voluntary_pension", taxable: null, label: "APV", amount: 20_000, currency: "clp" },
    ]);
    const updated = updateIncomeRegime(r.id, { ...BASE, base_salary: 1_200_000, lines: [{ side: "haber", kind: "bonus", taxable: true, label: "Bono", amount: 1, currency: "clp" }] });
    expect(updated).toMatchObject({ base_salary: 1_200_000, health_plan_amount: null, health_plan_currency: null });
    expect(updated.lines.map((l) => l.kind)).toEqual(["bonus"]);
    deleteIncomeRegime(r.id);
    expect(getIncomeRegime(r.id)).toBeNull();
    expect(db.prepare(`SELECT COUNT(*) AS n FROM income_regime_lines WHERE regime_id = ?`).get(r.id)).toEqual({ n: 0 });
    expect(inputError(() => deleteIncomeRegime(r.id)).status).toBe(404);
    expect(inputError(() => updateIncomeRegime(r.id, BASE)).status).toBe(404);
  });

  it("refuses a regime overlapping another of the same employer (by RUT or name)", () => {
    const first = regime({ ends_on: "2097-03-31" });
    expect(inputError(() => regime({ starts_on: "2097-03-31" })).message).toMatch(/^starts_on: .* overlaps regime/);
    expect(inputError(() => regime({ employer_name: "vitest  regimen spa", starts_on: "2096-01-01", ends_on: null })).message).toMatch(/^starts_on/);
    const second = regime({ starts_on: "2097-04-01" });
    expect(inputError(() => updateIncomeRegime(first.id, { ...BASE, ends_on: "2097-04-01" })).message).toMatch(/overlaps regime/);
    // Its own dates never overlap itself; another employer's never count.
    expect(updateIncomeRegime(second.id, { ...BASE, starts_on: "2097-05-01" }).starts_on).toBe("2097-05-01");
    regime({ employer_name: `${EMPLOYER} OTRO`, starts_on: "2097-02-01" });
    const rut = regime({ employer_name: `${EMPLOYER} RUT`, employer_rut: "77.111.222-3", starts_on: "2099-01-01" });
    expect(inputError(() => regime({ employer_name: "OTRA RAZON SOCIAL", employer_rut: "77111222-3", starts_on: "2099-06-01" })).message).toMatch(
      new RegExp(`overlaps regime ${rut.id}`)
    );
  });

  it("refuses what the simulation cannot read, naming the field", () => {
    expect(inputError(() => regime({ currency: "usd" })).message).toMatch(/^currency:/);
    expect(inputError(() => regime({ pension_fund: "habitat" })).message).toMatch(/^pension_fund: habitat has no worker rate/);
    expect(inputError(() => regime({ ends_on: "2096-12-31" })).message).toMatch(/^ends_on/);
    expect(inputError(() => regime({ health_plan_amount: 5 })).message).toMatch(/health_plan_amount and health_plan_currency/);
    expect(inputError(() => regime({ health_plan_amount: 5, health_plan_currency: "eur" })).message).toMatch(/^health_plan_currency/);
    const line = { label: "x", amount: 1, currency: "clp" };
    expect(inputError(() => regime({ lines: [{ ...line, side: "haber", kind: "voluntary_pension", taxable: true }] })).message).toMatch(/^lines\[0\]\.kind/);
    expect(inputError(() => regime({ lines: [{ ...line, side: "haber", kind: "bonus" }] })).message).toMatch(/^lines\[0\]\.taxable/);
    expect(inputError(() => regime({ lines: [{ ...line, side: "descuento", kind: "life_insurance", taxable: false }] })).message).toMatch(/^lines\[0\]\.taxable/);
    expect(inputError(() => regime({ lines: [{ ...line, side: "descuento", kind: "life_insurance", currency: "usd" }] })).message).toMatch(/^lines\[0\]\.currency/);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM income_regimes WHERE employer_name = ?`).get(EMPLOYER)).toEqual({ n: 0 });
  });

  it("days paid count the 30-day payroll month: start, end, both, whole; 31-day and February months", () => {
    const days = (starts_on: string, ends_on: string | null, month: string) => regimeDaysPaid({ starts_on, ends_on }, month);
    // Whole months, whatever their calendar length.
    expect(days("2097-01-01", null, "2097-03")).toBe(30);
    expect(days("2097-01-01", null, "2097-02")).toBe(30);
    // Start month: 30 − (S − 1), S capped at 30.
    expect(days("2097-03-10", null, "2097-03")).toBe(21);
    expect(days("2097-03-31", null, "2097-03")).toBe(1);
    expect(days("2097-03-30", null, "2097-03")).toBe(1);
    expect(days("2097-02-28", null, "2097-02")).toBe(3);
    // End month: min(E, 30); the month's last calendar day is a full month.
    expect(days("2097-01-01", "2097-03-07", "2097-03")).toBe(7);
    expect(days("2097-01-01", "2097-03-30", "2097-03")).toBe(30);
    expect(days("2097-01-01", "2097-03-31", "2097-03")).toBe(30);
    expect(days("2097-01-01", "2097-02-27", "2097-02")).toBe(27);
    expect(days("2097-01-01", "2097-02-28", "2097-02")).toBe(30);
    expect(days("2097-01-01", "2097-04-30", "2097-04")).toBe(30);
    // Both in one month: the overlap.
    expect(days("2097-03-10", "2097-03-20", "2097-03")).toBe(11);
    expect(days("2097-03-31", "2097-03-31", "2097-03")).toBe(1);
    // Working through February's last calendar day is paid through day 30: the 10th to the 28th =
    // 30 − 9 = 21, the 28th alone = 3, the whole month 30.
    expect(days("2097-02-10", "2097-02-28", "2097-02")).toBe(21);
    expect(days("2097-02-28", "2097-02-28", "2097-02")).toBe(3);
    expect(days("2097-02-01", "2097-02-28", "2097-02")).toBe(30);
    expect(days("2097-03-30", "2097-03-31", "2097-03")).toBe(1);
    // No day of the month.
    expect(days("2097-01-01", "2097-02-28", "2097-03")).toBe(0);
    expect(days("2097-04-01", null, "2097-03")).toBe(0);
  });

  it("a regime pays every month it covers a day of; the money is always expected on the month's pay day (a start after it: the last calendar day)", () => {
    expect(expectedPayDay(MONTH)).toBe(PAY_DAY);
    expect(regimePaysMonth({ starts_on: "2097-06-10", ends_on: null }, MONTH)).toBe(true);
    // Starting after the pay day: its days, expected on the month's last calendar day.
    expect(regimePaysMonth({ starts_on: "2097-06-29", ends_on: null }, MONTH)).toBe(true);
    expect(groupExpectedPayDay([{ starts_on: "2097-06-29", ends_on: null }], MONTH)).toBe("2097-06-30");
    // Ending before the pay day (a weekday or a Saturday): its days are paid with the month's payroll.
    expect(regimePaysMonth({ starts_on: "2097-01-01", ends_on: "2097-06-07" }, MONTH)).toBe(true);
    expect(groupExpectedPayDay([{ starts_on: "2097-01-01", ends_on: "2097-06-07" }], MONTH)).toBe(PAY_DAY);
    expect(groupExpectedPayDay([{ starts_on: "2097-01-01", ends_on: "2097-06-08" }], MONTH)).toBe(PAY_DAY);
    expect(groupExpectedPayDay([{ starts_on: "2097-01-01", ends_on: PAY_DAY }], MONTH)).toBe(PAY_DAY);
    expect(groupExpectedPayDay([{ starts_on: "2097-06-10", ends_on: null }], MONTH)).toBe(PAY_DAY);
    expect(regimePaysMonth({ starts_on: "2097-01-01", ends_on: "2097-05-31" }, MONTH)).toBe(false);
    const midMonth = regime({ starts_on: "2097-06-10" });
    const ending = regime({ employer_name: `${EMPLOYER} FIJO`, contract_type: "fixed_term", ends_on: "2097-06-15" });
    regime({ employer_name: `${EMPLOYER} TERMINADO`, contract_type: "fixed_term", ends_on: "2097-05-31" });
    regime({ employer_name: `${EMPLOYER} FUTURO`, starts_on: "2097-07-01" });
    expect(activeRegimesForMonth(MONTH).map((r) => r.id)).toEqual([ending.id, midMonth.id]);
    expect(simulateAlone(midMonth, MONTH)).toMatchObject({ days_paid: 21, pay_day: PAY_DAY });
    expect(simulateAlone(ending, MONTH)).toMatchObject({ days_paid: 15, pay_day: PAY_DAY });
  });

  it("groups one employer's regimes of a month into one payslip (by RUT or name), other employers apart", () => {
    const fixed = regime({ contract_type: "fixed_term", ends_on: "2097-06-07" });
    const indefinite = regime({ employer_name: "vitest regimen  spa", starts_on: "2097-06-08" });
    const other = regime({ employer_name: `${EMPLOYER} OTRO`, starts_on: "2097-06-08" });
    const groups = payslipGroupsForMonth(activeRegimesForMonth(MONTH), MONTH);
    expect(groups.map((g) => [g.regimes.map((r) => r.id), g.days])).toEqual([
      [[fixed.id, indefinite.id], [7, 23]],
      [[other.id], [23]],
    ]);
    // A month of one regime of each: two groups of one.
    expect(payslipGroupsForMonth(activeRegimesForMonth("2097-07"), "2097-07").map((g) => g.regimes.map((r) => r.id))).toEqual([[indefinite.id], [other.id]]);
  });

  it("works the days out per payslip: a contract through the 30th of a 31-day month leaves the 31st at 0", () => {
    const toThe30th = regime({ contract_type: "fixed_term", ends_on: "2097-07-30" });
    const from31st = regime({ starts_on: "2097-07-31" });
    // Alone, each counts on the payroll month: 30 and 1 (start capped at 30) — 31 together.
    expect([regimeDaysPaid(toThe30th, "2097-07"), regimeDaysPaid(from31st, "2097-07")]).toEqual([30, 1]);
    const [group] = payslipGroupsForMonth(activeRegimesForMonth("2097-07"), "2097-07");
    expect(group).toMatchObject({ regimes: [{ id: toThe30th.id }, { id: from31st.id }], days: [30, 0] });
    const payslip = simulatePayslipGroup(group!, "2097-07");
    expect(payslip).toMatchObject({ days_paid: 30, segments: [{ regime_id: toThe30th.id, days_paid: 30 }] });
    // February: the 27th, then from the 28th (30 − 27) = 27 + 3.
    const feb = [regime({ employer_name: `${EMPLOYER} FEB`, contract_type: "fixed_term", ends_on: "2097-02-27" }), regime({ employer_name: `${EMPLOYER} FEB`, starts_on: "2097-02-28" })];
    expect(payslipGroupsForMonth(feb, "2097-02")[0]!.days).toEqual([27, 3]);
  });

  it("one employer name never carries two RUTs; a regime without a RUT joins the same name's regime with one", () => {
    const withRut = regime({ employer_rut: "77.111.222-3", contract_type: "fixed_term", ends_on: "2097-06-07" });
    expect(inputError(() => regime({ employer_rut: "76.000.000-0", starts_on: "2099-01-01" })).message).toMatch(/^employer_rut: /);
    const noRut = regime({ employer_name: " vitest regimen spa ", employer_rut: null, starts_on: "2097-06-08" });
    expect(inputError(() => updateIncomeRegime(noRut.id, { ...BASE, employer_rut: "76.000.000-0", starts_on: "2097-06-08" })).message).toMatch(/^employer_rut: /);
    // The same RUT, or none, is fine; the two regimes are one payslip.
    expect(updateIncomeRegime(noRut.id, { ...BASE, employer_rut: "77111222-3", starts_on: "2097-06-08" }).employer_rut).toBe("77111222-3");
    updateIncomeRegime(noRut.id, { ...BASE, starts_on: "2097-06-08" });
    const groups = payslipGroupsForMonth(activeRegimesForMonth(MONTH), MONTH);
    expect(groups.map((g) => g.regimes.map((r) => r.id))).toEqual([[withRut.id, noRut.id]]);
  });

  it("the gratification cap reads the newest minimum wage stored on or before the month, from an older parameters month too", () => {
    const row = (period_month: string, minimum_wage: number | null): PayrollParametersRow => ({
      period_month,
      uf: 40_000,
      utm: 70_000,
      pension_cap_uf: 80,
      unemployment_cap_uf: 120,
      afp_employer_rate: 0.1,
      afc_worker_rate: 0.6,
      afc_employer_rate: 2.4,
      afp_worker_rates: { uno: 10.49 },
      minimum_wage,
    });
    const map = new Map([
      ["2095-01", row("2095-01", 500_000)],
      ["2095-03", row("2095-03", null)],
    ]);
    expect(payrollMinimumWageForMonth("2095-04", map)).toBe(500_000);
    expect(payrollMinimumWageForMonth("2094-12", map)).toBeNull();
    expect(payrollMinimumWageForMonth("2095-02", new Map([["2095-03", row("2095-03", null)]]))).toBeNull();

    // Stored: the 2095-03 parameters (no minimum wage) simulate April, the cap reads January's wage.
    const months = [
      { ...row("2095-01", 500_000), document: "2095-01.pdf" },
      { ...row("2095-03", null), document: "2095-03.pdf", afp_worker_rates: { uno: 10.49 } },
    ].map(({ minimum_wage, ...m }) => (minimum_wage == null ? m : { ...m, minimum_wage }));
    try {
      applyPayrollParameters(payrollParametersKind.payload.parse({ months }));
      const r = regime({ starts_on: "2095-01-01", ends_on: "2095-12-31", base_salary: 4_000_000, gratification: "legal" });
      // round(4,75 × 500.000 / 12) = 197.917.
      expect(simulateAlone(r, "2095-04").lines.find((l) => l.kind === "gratification")?.amount).toBe(197_917);
    } finally {
      db.prepare(`DELETE FROM payroll_parameters WHERE period_month IN ('2095-01', '2095-03')`).run();
    }
  });

  it("simulates with the newest parameters month on or before the month", () => {
    const r = regime();
    const p = simulateAlone(r, MONTH);
    expect(p).toMatchObject({ period_month: MONTH, pay_day: PAY_DAY, gross: 1_000_000, net: 819_100 });
    const old = regime({ starts_on: "1990-01-01", ends_on: "1990-12-31" });
    expect(() => simulateAlone(old, "1990-01")).toThrow(RegimeSimulationError);
    expect(() => simulateAlone(old, "1990-01")).toThrow(/no payroll parameters on or before 1990-01/);
  });

  it("a regime write drops the cached flows overview and its inputs", () => {
    const overview = cacheKeyFlowsOverview("vitest-income-regimes");
    const inputs = cacheKeyFlowsInputs("vitest-income-regimes");
    getAggregationCached(overview, () => 1);
    getAggregationCached(inputs, () => 1);
    const r = regime();
    ensureCacheFresh();
    expect(aggregationCacheHasForTest(overview)).toBe(false);
    expect(aggregationCacheHasForTest(inputs)).toBe(false);
    getAggregationCached(overview, () => 1);
    updateIncomeRegime(r.id, { ...BASE, lines: [{ side: "haber", kind: "bonus", taxable: true, label: "Bono", amount: 5, currency: "clp" }] });
    ensureCacheFresh();
    expect(aggregationCacheHasForTest(overview)).toBe(false);
  });
});

describe("US W-2 regimes", () => {
  it("stores the EIN, the anchor pay date and the elections, and moves between jurisdictions on edit", () => {
    const r = createIncomeRegime(US);
    expect(r).toMatchObject({
      jurisdiction: "us",
      employer_rut: "89-0000001",
      pay_period: "biweekly",
      pay_day_rule: "anchor",
      pay_anchor_date: "2097-01-16",
      base_salary: 130_000,
      us_elections: US.us_elections,
    });
    expect(getIncomeRegime(r.id)).toEqual(r);
    expect(listIncomeRegimes().find((x) => x.id === r.id)).toEqual(r);
    const raised = updateIncomeRegime(r.id, { ...US, us_elections: { ...US.us_elections, retirement_401k_rate: 0.1 } });
    expect(raised.us_elections.retirement_401k_rate).toBe(0.1);
    // Edited into a Chilean regime: the elections go with the US payroll.
    const chilean = updateIncomeRegime(r.id, { ...BASE, employer_name: US.employer_name });
    expect(chilean).toMatchObject({ jurisdiction: "cl", pension_fund: "uno", lines: [] });
    expect(electionRows(r.id)).toBe(0);
    const again = createIncomeRegime({ ...US, employer_name: `${EMPLOYER} US2`, employer_rut: "89-0000002" });
    deleteIncomeRegime(again.id);
    expect(electionRows(again.id)).toBe(0);
  });

  it("refuses what the US federal payroll is not", () => {
    expect(inputError(() => createIncomeRegime({ ...US, currency: "clp" })).message).toMatch(/^currency/);
    expect(inputError(() => createIncomeRegime({ ...US, employer_rut: "12345" })).message).toMatch(/^employer_rut.*EIN/);
    expect(inputError(() => createIncomeRegime({ ...US, pay_anchor_date: "2097-01-04" })).message).toMatch(/^pay_anchor_date must not be before/);
    expect(inputError(() => createIncomeRegime({ ...US, ends_on: "2097-01-10" })).message).toMatch(/^pay_anchor_date must not be after/);
    const badStatus = { ...US, us_elections: { ...US.us_elections, w4_filing_status: "head_of_household" } } as unknown as UsIncomeRegimeInput;
    expect(inputError(() => createIncomeRegime(badStatus)).message).toMatch(/^us_elections\.w4_filing_status/);
    expect(inputError(() => createIncomeRegime({ ...US, us_elections: { ...US.us_elections, employer_match_rate: 1.5 } })).message).toMatch(
      /^us_elections\.employer_match_rate/
    );
    expect(inputError(() => createIncomeRegime({ ...US, us_elections: { ...US.us_elections, hsa: -1 } })).message).toMatch(/^us_elections\.hsa/);
  });

  it("takes a Chilean RUT and a US EIN under one name as a transfer, never one employer", () => {
    const name = `${EMPLOYER} NW`;
    createIncomeRegime({ ...BASE, employer_name: name, employer_rut: "77.111.222-3", ends_on: "2097-04-14" });
    // The US entity of the same company, its dates touching the Chilean contract's: allowed.
    const us = createIncomeRegime({ ...US, employer_name: name, starts_on: "2097-04-01", pay_anchor_date: "2097-04-17" });
    expect(us.jurisdiction).toBe("us");
    // Within the US payroll, one EIN's regimes may not overlap, and one name names one EIN.
    expect(inputError(() => createIncomeRegime({ ...US, employer_name: name, starts_on: "2097-06-01", pay_anchor_date: "2097-06-05" })).message).toMatch(
      /^starts_on.*overlaps/
    );
    expect(inputError(() => createIncomeRegime({ ...US, employer_name: name, employer_rut: "89-0000009" })).message).toMatch(/^employer_rut/);
  });

  it("has no monthly payslip: its view lists its pays, or why they cannot be simulated", () => {
    const us = createIncomeRegime(US);
    expect(activeRegimesForMonth("2097-06").map((r) => r.id)).not.toContain(us.id);
    // 2097 is no year of the US law table.
    expect(regimeMonthSimulation(us, us.id, "2097-06")).toMatchObject({ simulated: null, simulation_error: { code: "no_us_tax_year" }, us_pays: [] });
    const tx = createIncomeRegime(US_2025);
    expect(regimeMonthSimulation(tx, tx.id, "2025-07")).toMatchObject({
      simulated: null,
      expected_on: "2025-07-03",
      simulation_error: null,
      us_pays: [
        { pay_date: "2025-07-03", on_file: false, stub: { currency: "usd", net: stubs2025().first.net } },
        { pay_date: "2025-07-18", on_file: false, stub: { currency: "usd", net: stubs2025().second.net } },
      ],
    });
  });
});

describe("a US regime's projection, one item per pay", () => {
  const e = US_2025.us_elections;
  const parts = (s: SimulatedUsPayStub) => ({
    expenses: Math.round((s.federal + s.socialSecurity + s.medicare + s.medical + s.dentalVision) * 100) / 100,
    deposits: Math.round((s.k401 + s.hsa) * 100) / 100,
  });
  const usCredit = (received_on: string, amount_usd: number): ProjectionIncomeLine => ({
    movement_id: 900_000 + Math.round(amount_usd * 100),
    received_on,
    description: "EXAMPLE TX PAYROLL",
    amount_clp: 999_999,
    amount_usd,
  });

  it("projects each pay landing in the month, in dollars, late past its own pay date", () => {
    const tx = createIncomeRegime(US_2025);
    const { first, second } = stubs2025();
    const p = currentMonthIncomeProjection("2025-07-10", [])!;
    expect(p.errors).toEqual([]);
    const items = p.items.filter((i) => i.regime_id === tx.id);
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({
      jurisdiction: "us",
      currency: "usd",
      regime_ids: [tx.id],
      expected_on: "2025-07-03",
      late: true,
      net_received: false,
      gross: first.gross,
      deductions: first.deductions,
      net: first.net,
      income: Math.round((first.net + first.deductions) * 100) / 100,
      ...parts(first),
    });
    expect(items[1]).toMatchObject({ expected_on: "2025-07-18", late: false, net: second.net, ...parts(second) });
    // The second pay continues the first's year to date (the 401(k) limit and the FICA wages run on).
    expect(second.k401).toBe(Math.round(second.gross * e.retirement_401k_rate * 100) / 100);
  });

  it("a credit held in dollars clears its pay; a peso credit of the same figure does not", () => {
    const tx = createIncomeRegime(US_2025);
    const { first } = stubs2025();
    const paid = currentMonthIncomeProjection("2025-07-20", [usCredit("2025-07-03", first.net)])!.items.filter((i) => i.regime_id === tx.id);
    expect(paid.map((i) => [i.expected_on, i.net_received, i.late])).toEqual([
      ["2025-07-03", true, false],
      ["2025-07-18", false, true],
    ]);
    expect(paid[0]!.income).toBe(first.deductions);
    const pesos: ProjectionIncomeLine = { ...usCredit("2025-07-03", first.net), amount_clp: first.net, amount_usd: null };
    expect(currentMonthIncomeProjection("2025-07-20", [pesos])!.items.filter((i) => i.net_received)).toEqual([]);
  });

  it("a credit is the pay of its own date, even when an earlier pay of the regime nets the same", () => {
    const tx = createIncomeRegime(US_2025);
    const { second } = stubs2025();
    const items = currentMonthIncomeProjection("2025-07-20", [usCredit("2025-07-18", second.net)])!.items.filter((i) => i.regime_id === tx.id);
    expect(items.map((i) => [i.expected_on, i.net_received])).toEqual([
      ["2025-07-03", false],
      ["2025-07-18", true],
    ]);
  });

  it("projects a pay scheduled on the start that lands in the month before it", () => {
    // January 1, 2025 is a bank holiday: the first pay lands on December 31, 2024.
    const tx = createIncomeRegime({ ...US_2025, starts_on: "2025-01-01", pay_anchor_date: "2025-01-01" });
    const items = currentMonthIncomeProjection("2024-12-20", [])!.items.filter((i) => i.regime_id === tx.id);
    expect(items.map((i) => [i.jurisdiction, i.expected_on])).toEqual([["us", "2024-12-31"]]);
    expect(regimeMonthSimulation(tx, tx.id, "2024-12")).toMatchObject({ expected_on: "2024-12-31", us_pays: [{ pay_date: "2024-12-31", on_file: false }] });
  });

  it("a stub on file within three days of a pay is that pay, and the next one continues from it", () => {
    const tx = createIncomeRegime(US_2025);
    const { first, second } = stubs2025();
    const restoreFx = overrideFxDaily([["2025-07-02", 950]]);
    try {
      applyEmploymentPayslips(
        employmentPayslipsKind.payload.parse({
          parser_version: "vitest",
          payslips: [
            {
              jurisdiction: "us",
              pay_period: "biweekly",
              document: "vitest-income-regimes/us-2025-07-02.pdf",
              period_month: "2025-07",
              pay_date: "2025-07-02",
              period_start: "2025-06-16",
              period_end: "2025-06-29",
              employer: { name: US_2025.employer_name, ein: US_2025.employer_rut },
              kind: "salary",
              w4: { filing_status: "single" },
              gross_pay: first.gross,
              total_deductions: first.deductions,
              net_pay: first.net,
              lines: first.lines.map((l, position) => ({ position, side: l.side, label: l.label, amount: l.amount })),
            },
          ],
        })
      );
      const items = currentMonthIncomeProjection("2025-07-10", [])!.items.filter((i) => i.regime_id === tx.id);
      expect(items.map((i) => [i.expected_on, i.net])).toEqual([["2025-07-18", second.net]]);
    } finally {
      restoreFx();
    }
  });

  it("reports a pay in a year the US law does not list, beside the Chilean payslip", () => {
    const cl = regime();
    const us = createIncomeRegime(US);
    const p = currentMonthIncomeProjection("2097-06-10", [])!;
    expect(p.items.map((i) => [i.jurisdiction, i.regime_id])).toEqual([["cl", cl.id]]);
    expect(p.errors).toEqual([expect.objectContaining({ regime_id: us.id, code: "no_us_tax_year" })]);
  });
});

describe("current month's income projection", () => {
  // 1.000.000 uncapped: net 819.100; spending 74.900 (AFP commission + health), payroll savings 106.000.
  const NET = 819_100;
  const EXPENSES = 74_900;
  const DEPOSITS = 106_000;
  let nextMovement = 1;
  const credit = (received_on: string, description: string, amount_clp = NET): ProjectionIncomeLine => ({
    movement_id: nextMovement++,
    received_on,
    description,
    amount_clp,
    amount_usd: null,
  });
  /** The item as the Chilean payslip it is (throws on a US pay). */
  const clItem = (i: IncomeProjectionItem | undefined): ClIncomeProjectionItem => {
    if (i?.jurisdiction !== "cl") throw new Error("expected a Chilean projection item");
    return i;
  };
  const insertPayslip = (employer_name: string, employer_rut: string | null = null, doc = PAYSLIP_DOC) =>
    db
      .prepare(`INSERT INTO payroll_work_earnings (period_month, employer_name, employer_rut, earning_type, liquido_minor, source_pdf) VALUES (?, ?, ?, 'salary', ?, ?)`)
      .run(MONTH, employer_name, employer_rut, NET, doc);

  it("is null when no regime pays this month", () => {
    regime({ starts_on: "2097-07-01" });
    expect(currentMonthIncomeProjection("2097-06-10", [])).toBeNull();
  });

  it("projects the whole simulated salary before anything arrives", () => {
    const r = regime();
    const p = currentMonthIncomeProjection("2097-06-10", [])!;
    expect(p).toMatchObject({ period_month: MONTH, errors: [] });
    expect(p.items).toHaveLength(1);
    expect(p.items[0]).toMatchObject({ jurisdiction: "cl", currency: "clp", income: NET + EXPENSES + DEPOSITS, expenses: EXPENSES, deposits: DEPOSITS });
    expect(p.items[0]).toMatchObject({ regime_id: r.id, employer_name: EMPLOYER, expected_on: PAY_DAY, late: false, net_received: false });
    expect(clItem(p.items[0]).payslip.net).toBe(NET);
  });

  it("an APV is projected income, never a projected deposit", () => {
    regime({ lines: [{ side: "descuento", kind: "voluntary_pension", label: "APV", amount: 20_000, currency: "clp" }] });
    const p = currentMonthIncomeProjection("2097-06-10", [])!;
    expect(clItem(p.items[0]).payslip).toMatchObject({ net: NET - 20_000, voluntary_savings: 20_000, payroll_savings: DEPOSITS });
    expect(p.items[0]).toMatchObject({ income: NET + EXPENSES + DEPOSITS, expenses: EXPENSES, deposits: DEPOSITS });
  });

  it("a credit near the net clears it, any day of the month: named within 20 %, unnamed within 2 %", () => {
    regime();
    const received = (line: ProjectionIncomeLine, today = "2097-06-30") => currentMonthIncomeProjection(today, [line])!.items[0]!;
    const named = credit("2097-06-03", `TRANSF DE ${EMPLOYER}`, Math.round(NET * 0.85));
    expect(received(named)).toMatchObject({
      net_received: true,
      late: false,
      income: EXPENSES + DEPOSITS,
      // The credit that paid it: its movement, its day and its own amount (what landed, not the simulated net).
      received: { movement_id: named.movement_id, on: "2097-06-03", amount: { value: Math.round(NET * 0.85), currency: "clp" } },
    });
    expect(received(credit("2097-06-29", "ABONO REMUNERACIONES", Math.round(NET * 1.15))).net_received).toBe(true);
    expect(received(credit("2097-06-28", "TRANSF DE PAGOS NOMINA SPA", Math.round(NET * 0.99))).net_received).toBe(true);
    expect(received(credit("2097-06-28", "TRANSF DE PAGOS NOMINA SPA", Math.round(NET * 0.9)))).toMatchObject({ net_received: false, late: true, received: null });
    // A reimbursement or a mid-month advance from the employer never clears the net.
    expect(received(credit("2097-06-12", `TRANSF DE ${EMPLOYER}`, 35_000)).net_received).toBe(false);
    expect(received(credit("2097-06-15", `TRANSF DE ${EMPLOYER}`, 300_000)).net_received).toBe(false);
    // Last month's salary is last month's.
    expect(received(credit("2097-05-31", `TRANSF DE ${EMPLOYER}`)).net_received).toBe(false);
  });

  it("each credit clears at most one regime: the closest amount first, then the lower regime id", () => {
    const a = regime();
    const b = regime({ employer_name: `${EMPLOYER} DOS` });
    const one = currentMonthIncomeProjection("2097-06-30", [credit("2097-06-28", "ABONO REMUNERACIONES")])!;
    expect(one.items.map((i) => [i.regime_id, i.net_received])).toEqual([
      [a.id, true],
      [b.id, false],
    ]);
    const two = currentMonthIncomeProjection("2097-06-30", [credit("2097-06-28", "ABONO REMUNERACIONES"), credit("2097-06-28", "ABONO REMUNERACIONES", NET + 1)])!;
    expect(two.items.every((i) => i.net_received)).toBe(true);
  });

  it("reads late past its pay day with no credit and no payslip", () => {
    regime();
    expect(currentMonthIncomeProjection("2097-06-28", [])!.items[0]!.late).toBe(false);
    expect(currentMonthIncomeProjection("2097-06-30", [])!.items[0]).toMatchObject({ late: true, net_received: false });
  });

  it("with one regime active, any Chilean salary payslip of the month clears it", () => {
    regime();
    insertPayslip("NOMBRE LEGAL DISTINTO LIMITADA");
    expect(currentMonthIncomeProjection("2097-06-30", [])).toBeNull();
  });

  it("with several regimes, a payslip clears the one its RUT or its employer-name tokens name", () => {
    regime({ employer_rut: "77.111.222-3" });
    const other = regime({ employer_name: "VITEST REGIMEN SEGUNDO EMPLEO SPA" });
    insertPayslip("OTRO NOMBRE LTDA", "771112223");
    expect(currentMonthIncomeProjection("2097-06-30", [])!.items.map((i) => i.regime_id)).toEqual([other.id]);
    insertPayslip("EMPLEO SEGUNDO LTDA", null, "vitest-income-regimes/2097-06-b.pdf");
    expect(currentMonthIncomeProjection("2097-06-30", [])).toBeNull();
  });

  it("sums two regimes and leaves out a fixed term that ended the month before", () => {
    regime();
    regime({ employer_name: `${EMPLOYER} DOS`, contract_type: "fixed_term" });
    regime({ employer_name: `${EMPLOYER} TERMINADO`, contract_type: "fixed_term", ends_on: "2097-05-31" });
    const p = currentMonthIncomeProjection("2097-06-10", [])!;
    expect(p.items.map((i) => i.employer_name)).toEqual([EMPLOYER, `${EMPLOYER} DOS`]);
    // The fixed term: no unemployment (6.000 less deposits, 6.000 more net).
    expect(p.items[1]).toMatchObject({ income: NET + 6_000 + EXPENSES + DEPOSITS - 6_000, expenses: EXPENSES, deposits: DEPOSITS - 6_000 });
    expect(p.items[0]!.deposits + p.items[1]!.deposits).toBe(DEPOSITS + DEPOSITS - 6_000);
  });

  describe("a regime ending on the 7th of the month in progress", () => {
    // 7 of 30 days of 1.000.000: base 233.333; AFP 24.477 (10 % = 23.333, commission 1.144);
    // 7 % 16.333; AFC 1.400; no tax. Net 191.123.
    const P_NET = 191_123;
    const P_EXPENSES = 1_144 + 16_333;
    const P_DEPOSITS = 23_333 + 1_400;
    const ending = () => regime({ ends_on: "2097-06-07" });

    it("projects its prorated salary, expected on the month's pay day", () => {
      const r = ending();
      const item = currentMonthIncomeProjection("2097-06-05", [])!.items[0]!;
      expect(item).toMatchObject({ regime_id: r.id, expected_on: PAY_DAY, late: false, net_received: false });
      expect(clItem(item).payslip).toMatchObject({ days_paid: 7, gross: 233_333, net: P_NET, pay_day: PAY_DAY });
      expect(item).toMatchObject({ income: P_NET + P_EXPENSES + P_DEPOSITS, expenses: P_EXPENSES, deposits: P_DEPOSITS });
    });

    it("reads late only after the month's pay day", () => {
      ending();
      expect(currentMonthIncomeProjection("2097-06-08", [])!.items[0]!.late).toBe(false);
      expect(currentMonthIncomeProjection("2097-06-28", [])!.items[0]!.late).toBe(false);
      expect(currentMonthIncomeProjection("2097-06-29", [])!.items[0]!.late).toBe(true);
    });

    it("is cleared by a credit near the PRORATED net, not by one near a full month's", () => {
      ending();
      const near = currentMonthIncomeProjection("2097-06-30", [credit("2097-06-20", `TRANSF DE ${EMPLOYER}`, Math.round(P_NET * 1.1))])!;
      expect(near.items[0]).toMatchObject({ net_received: true, late: false, income: P_EXPENSES + P_DEPOSITS });
      const full = currentMonthIncomeProjection("2097-06-30", [credit("2097-06-20", `TRANSF DE ${EMPLOYER}`, NET)])!;
      expect(full.items[0]).toMatchObject({ net_received: false, late: true });
    });

    it("is cleared by the month's payslip", () => {
      ending();
      insertPayslip(EMPLOYER);
      expect(currentMonthIncomeProjection("2097-06-12", [])).toBeNull();
    });
  });

  describe("one employer's fixed term to the 7th, then an indefinite contract from the 8th", () => {
    // One payslip of 7 + 23 days of 1.000.000: base 1.000.000; AFP 104.900 (10 % = 100.000); 7 %
    // 70.000; AFC on the indefinite share round(1.000.000 × 23/30) = 766.667 × 0,6 % = 4.600; no tax.
    const C_NET = 1_000_000 - 104_900 - 70_000 - 4_600;
    const C_EXPENSES = 4_900 + 70_000;
    const C_DEPOSITS = 100_000 + 4_600;
    const split = () => [regime({ contract_type: "fixed_term", ends_on: "2097-06-07" }), regime({ starts_on: "2097-06-08" })] as const;

    it("is one item: one payslip, one net, the regime in force at pay day", () => {
      const [fixed, indefinite] = split();
      const p = currentMonthIncomeProjection("2097-06-10", [])!;
      expect(p.items).toHaveLength(1);
      const item = p.items[0]!;
      expect(item).toMatchObject({ regime_id: indefinite.id, regime_ids: [fixed.id, indefinite.id], employer_name: EMPLOYER, expected_on: PAY_DAY, late: false });
      expect(clItem(item).payslip).toMatchObject({ days_paid: 30, gross: 1_000_000, net: C_NET });
      expect(clItem(item).payslip.segments).toEqual([
        { regime_id: fixed.id, contract_type: "fixed_term", days_paid: 7 },
        { regime_id: indefinite.id, contract_type: "indefinite", days_paid: 23 },
      ]);
      expect(p.errors).toEqual([]);
      expect(item).toMatchObject({ income: C_NET + C_EXPENSES + C_DEPOSITS, expenses: C_EXPENSES, deposits: C_DEPOSITS });
    });

    it("one credit near the combined net clears it; the month's payslip clears it whole", () => {
      split();
      const paid = currentMonthIncomeProjection("2097-06-30", [credit("2097-06-28", `TRANSF DE ${EMPLOYER}`, C_NET)])!;
      expect(paid.items).toHaveLength(1);
      expect(paid.items[0]).toMatchObject({ net_received: true, late: false, income: C_EXPENSES + C_DEPOSITS });
      insertPayslip("NOMBRE LEGAL DISTINTO LIMITADA");
      expect(currentMonthIncomeProjection("2097-06-30", [])).toBeNull();
    });

    it("two different employers stay two payslips", () => {
      regime({ contract_type: "fixed_term", ends_on: "2097-06-07" });
      regime({ employer_name: `${EMPLOYER} OTRO`, starts_on: "2097-06-08" });
      const p = currentMonthIncomeProjection("2097-06-10", [])!;
      expect(p.items.map((i) => [i.employer_name, clItem(i).payslip.days_paid, i.regime_ids.length])).toEqual([
        [EMPLOYER, 7, 1],
        [`${EMPLOYER} OTRO`, 23, 1],
      ]);
    });

    it("a payslip the data cannot simulate is reported once, under the regime in force at pay day", () => {
      const [, indefinite] = split();
      db.prepare(`UPDATE income_regimes SET pension_fund = 'sinfondo' WHERE id = ?`).run(indefinite.id);
      const p = currentMonthIncomeProjection("2097-06-10", [])!;
      expect(p.items).toEqual([]);
      expect(p.errors).toEqual([{ regime_id: indefinite.id, employer_name: EMPLOYER, display_name: EMPLOYER, code: "no_pension_rate", message: expect.stringMatching(/no sinfondo rate/) }]);
    });
  });

  it("reports a regime the month's data cannot simulate and keeps the others", () => {
    const ok = regime();
    const broken = regime({ employer_name: `${EMPLOYER} ROTO` });
    // An AFP the parameters month used publishes no rate for (validated against the newest month only when saved).
    db.prepare(`UPDATE income_regimes SET pension_fund = 'sinfondo' WHERE id = ?`).run(broken.id);
    const p = currentMonthIncomeProjection("2097-06-10", [])!;
    expect(p.items.map((i) => i.regime_id)).toEqual([ok.id]);
    expect(p.errors).toEqual([
      { regime_id: broken.id, employer_name: `${EMPLOYER} ROTO`, display_name: `${EMPLOYER} ROTO`, code: "no_pension_rate", message: expect.stringMatching(/no sinfondo rate/) },
    ]);
    // Only errors: still a projection, so the reader can say why.
    deleteIncomeRegime(ok.id);
    const alone = currentMonthIncomeProjection("2097-06-10", [])!;
    expect(alone).toMatchObject({ items: [], errors: [{ regime_id: broken.id }] });
    // No parameters on or before the month at all.
    deleteIncomeRegime(broken.id);
    regime({ starts_on: "1990-01-01", ends_on: "1990-12-31" });
    expect(currentMonthIncomeProjection("1990-06-10", [])!.errors[0]).toMatchObject({
      code: "no_parameters",
      message: expect.stringMatching(/no payroll parameters on or before 1990-06/),
    });
  });
});

describe("income regime routes", () => {
  let server: Server;
  let base = "";
  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    registerIncomeRegimeRoutes(app);
    app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    });
    server = await new Promise<Server>((resolve) => {
      const started: Server = app.listen(0, "127.0.0.1", () => resolve(started));
    });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const call = async (method: string, path: string, body?: unknown) => {
    const r = await fetch(`${base}${path}`, {
      method,
      headers: { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: r.status, body: r.status === 204 ? null : await r.json() };
  };

  it("declares, lists, edits and deletes; a refused body names its field", async () => {
    // A regime that started after this month's pay day: listed without a simulation.
    const future = { ...BASE, starts_on: "2097-01-01" };
    const created = await call("POST", "/api/income/regimes", future);
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ employer_name: EMPLOYER, simulated: null, expected_on: null, lines: [] });
    const listed = await call("GET", "/api/income/regimes");
    expect(listed.status).toBe(200);
    expect(listed.body.regimes.find((r: { id: number }) => r.id === created.body.id)).toMatchObject({ simulated: null });
    expect(listed.body.pension_funds).toEqual(["uno"]);
    const put = await call("PUT", `/api/income/regimes/${created.body.id}`, { ...future, base_salary: 2_000_000 });
    expect(put.body).toMatchObject({ base_salary: 2_000_000 });
    expect(await call("PUT", "/api/income/regimes/999999999", future)).toMatchObject({ status: 404 });
    expect(await call("POST", "/api/income/regimes", { ...future, base_salary: "1000" })).toMatchObject({ status: 400, body: { error: expect.stringMatching(/base_salary/) } });
    expect(await call("POST", "/api/income/regimes", { ...future, pension_fund: "habitat" })).toMatchObject({ status: 400, body: { error: expect.stringMatching(/^pension_fund/) } });
    expect(await call("DELETE", `/api/income/regimes/${created.body.id}`)).toMatchObject({ status: 204 });
    expect(await call("DELETE", `/api/income/regimes/${created.body.id}`)).toMatchObject({ status: 404 });
  });

  it("refuses a body without its jurisdiction, and declares a US regime", async () => {
    const { jurisdiction: _jurisdiction, ...unnamed } = { ...BASE, starts_on: "2097-01-01" };
    expect(await call("POST", "/api/income/regimes", unnamed)).toMatchObject({ status: 400, body: { error: expect.stringMatching(/jurisdiction/) } });
    const created = await call("POST", "/api/income/regimes", US);
    expect(created).toMatchObject({
      status: 201,
      body: { jurisdiction: "us", employer_rut: "89-0000001", us_elections: US.us_elections, simulated: null, expected_on: null, simulation_error: null },
    });
    const listed = await call("GET", "/api/income/regimes");
    expect(listed.body.regimes.find((r: { id: number }) => r.id === created.body.id)).toMatchObject({ jurisdiction: "us" });
    expect(await call("POST", "/api/income/regimes", { ...US, us_elections: { ...US.us_elections, retirement_401k_rate: 2 } })).toMatchObject({
      status: 400,
      body: { error: expect.stringMatching(/retirement_401k_rate/) },
    });
  });

  it("prefills from the newest payslip, or says why it cannot", async () => {
    const insert = (month: string, doc: string) =>
      Number(
        db
          .prepare(
            `INSERT INTO payroll_work_earnings (period_month, employer_name, employer_rut, earning_type, liquido_minor, source_pdf, pension_fund, total_imponible_clp, uf_mes)
             VALUES (?, 'VITEST REGIMEN PREFILL SPA', NULL, 'salary', 900000, ?, 'uno', 1000000, 40000)`
          )
          .run(month, doc).lastInsertRowid
      );
    const line = db.prepare(`INSERT INTO payslip_lines (payslip_id, position, side, section, label, amount_minor, kind) VALUES (?, ?, ?, ?, ?, ?, ?)`);
    const good = insert("2097-07", "vitest-income-regimes/2097-07.pdf");
    line.run(good, 0, "haber", "imponible", "Sueldo base", 1_000_000, "base_salary");
    line.run(good, 1, "descuento", "legal", "Cotización salud", 70_000, "health");
    const listed = await call("GET", "/api/income/regimes");
    expect(listed.body).toMatchObject({
      prefill_error: null,
      prefill: { employer_name: "VITEST REGIMEN PREFILL SPA", base_salary: 1_000_000, pension_fund: "uno", contract_type: "fixed_term", gratification: "none", health_plan_amount: null },
    });
    const broken = insert("2097-08", "vitest-income-regimes/2097-08.pdf");
    line.run(broken, 0, "haber", "imponible", "Bono", 1_000_000, "bonus");
    expect((await call("GET", "/api/income/regimes")).body).toMatchObject({ prefill: null,
      prefill_error: { code: "no_base_salary", message: expect.stringMatching(/no base salary line/) },
    });
  });

  it("lists a regime this month's data cannot simulate with its reason", async () => {
    const r = regime({ starts_on: "2000-01-01", ends_on: null });
    db.prepare(`UPDATE income_regimes SET pension_fund = 'sinfondo' WHERE id = ?`).run(r.id);
    const listed = await call("GET", "/api/income/regimes");
    expect(listed.status).toBe(200);
    expect(listed.body.regimes.find((x: { id: number }) => x.id === r.id)).toMatchObject({
      simulated: null,
      expected_on: expect.any(String),
      simulation_error: { code: "no_pension_rate", message: expect.stringMatching(/no sinfondo rate/) },
    });
  });

  it("a plan's currency and each line's currency round-trip unchanged through GET → PUT (UF or pesos)", async () => {
    const lines = [
      { side: "haber", kind: "allowance", taxable: false, label: "Colación", amount: 60_000, currency: "clp" },
      { side: "descuento", kind: "voluntary_pension", taxable: null, label: "APV", amount: 20_000, currency: "clp" },
    ];
    for (const [i, plan] of [[4.5, "uf"], [250_000, "clp"]] as const) {
      const created = await call("POST", "/api/income/regimes", {
        ...BASE,
        employer_name: `${EMPLOYER} PLAN ${i}`,
        health_plan_amount: plan === "uf" ? 4.5 : 250_000,
        health_plan_currency: plan,
        lines,
      });
      expect(created, JSON.stringify(created.body)).toMatchObject({ status: 201 });
      const read = (await call("GET", "/api/income/regimes")).body.regimes.find((r: { id: number }) => r.id === created.body.id);
      const { id: _id, created_at: _c, simulated: _s, expected_on: _e, simulation_error: _x, ...body } = read;
      const put = await call("PUT", `/api/income/regimes/${created.body.id}`, { ...body, lines: body.lines.map(({ position: _p, ...l }: { position: number }) => l) });
      expect(put.status).toBe(200);
      const again = (await call("GET", "/api/income/regimes")).body.regimes.find((r: { id: number }) => r.id === created.body.id);
      expect(again).toEqual(read);
      expect(again).toMatchObject({ health_plan_currency: plan, lines: lines.map((l) => ({ currency: l.currency })) });
    }
  });

  describe("in a month where one employer's contract changes (June 2097)", () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2097-06-10T15:00:00Z"));
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it("lists both regimes with the same combined payslip and pay day", async () => {
      const fixed = regime({ contract_type: "fixed_term", ends_on: "2097-06-07" });
      const indefinite = regime({ starts_on: "2097-06-08" });
      const listed = (await call("GET", "/api/income/regimes")).body.regimes as { id: number; simulated: { days_paid: number; segments: unknown[] }; expected_on: string }[];
      const a = listed.find((r) => r.id === fixed.id)!;
      const b = listed.find((r) => r.id === indefinite.id)!;
      expect(a.simulated).toEqual(b.simulated);
      expect(a.expected_on).toBe(PAY_DAY);
      expect(b.expected_on).toBe(PAY_DAY);
      expect(a.simulated).toMatchObject({
        days_paid: 30,
        segments: [
          { regime_id: fixed.id, contract_type: "fixed_term", days_paid: 7 },
          { regime_id: indefinite.id, contract_type: "indefinite", days_paid: 23 },
        ],
      });
    });

    it("previews a draft combined with the employer's other stored regimes; `id` = the regime being edited", async () => {
      const fixed = regime({ contract_type: "fixed_term", ends_on: "2097-06-07" });
      // A new regime from the 8th: 7 + 23 days, the draft unsaved.
      const fresh = await call("POST", "/api/income/regimes/simulate", { ...BASE, starts_on: "2097-06-08" });
      expect(fresh.status).toBe(200);
      expect(fresh.body).toMatchObject({
        expected_on: PAY_DAY,
        simulated: { days_paid: 30, segments: [{ regime_id: fixed.id, days_paid: 7 }, { regime_id: null, contract_type: "indefinite", days_paid: 23 }] },
      });
      // Editing the stored indefinite regime: its stored self is left out, the draft takes its place.
      const indefinite = regime({ starts_on: "2097-06-08" });
      const edit = await call("POST", "/api/income/regimes/simulate", { ...BASE, starts_on: "2097-06-08", base_salary: 2_000_000, id: indefinite.id });
      expect(edit.body.simulated).toMatchObject({ days_paid: 30, segments: [{ regime_id: fixed.id }, { regime_id: indefinite.id, days_paid: 23 }] });
      // Base 233.333 + round(2.000.000 × 23/30) = 1.533.333.
      expect(edit.body.simulated.lines[0]).toMatchObject({ kind: "base_salary", amount: 233_333 + 1_533_333 });
      // Without the id the stored regime overlaps the draft: refused as on save.
      expect(await call("POST", "/api/income/regimes/simulate", { ...BASE, starts_on: "2097-06-08" })).toMatchObject({ status: 400, body: { error: expect.stringMatching(/overlaps regime/) } });
      expect(await call("POST", "/api/income/regimes/simulate", { ...BASE, id: 999_999_999 })).toMatchObject({ status: 404 });
      expect(await call("POST", "/api/income/regimes/simulate", { ...BASE, id: "1" })).toMatchObject({ status: 400, body: { error: expect.stringMatching(/^id/) } });
    });
  });

  it("takes a short name: trimmed, cleared by blank or null, never matched on", async () => {
    const future = { ...BASE, starts_on: "2097-01-01" };
    const created = await call("POST", "/api/income/regimes", { ...future, short_name: "  Corto Acme  " });
    expect(created).toMatchObject({ status: 201, body: { employer_name: EMPLOYER, short_name: "Corto Acme" } });
    expect((await call("GET", "/api/income/regimes")).body.regimes.find((r: { id: number }) => r.id === created.body.id)).toMatchObject({ short_name: "Corto Acme" });
    expect(await call("PUT", `/api/income/regimes/${created.body.id}`, { ...future, short_name: "   " })).toMatchObject({ status: 200, body: { short_name: null } });
    expect(await call("PUT", `/api/income/regimes/${created.body.id}`, { ...future, short_name: "Otro" })).toMatchObject({ body: { short_name: "Otro", display_name: "Otro" } });
    // An edit that leaves the field out (a tab from before it existed) keeps the stored short name.
    expect(await call("PUT", `/api/income/regimes/${created.body.id}`, future)).toMatchObject({ body: { short_name: "Otro" } });
    expect(await call("PUT", `/api/income/regimes/${created.body.id}`, { ...future, short_name: null })).toMatchObject({ body: { short_name: null, display_name: EMPLOYER } });
    expect(await call("PUT", `/api/income/regimes/${created.body.id}`, { ...future, short_name: "x".repeat(41) })).toMatchObject({ status: 400 });
    expect(await call("POST", "/api/income/regimes", { ...future, employer_name: `${EMPLOYER} DOS`, short_name: 5 })).toMatchObject({ status: 400 });
  });

  it("previews a regime's payslip without storing it", async () => {
    const before = db.prepare(`SELECT COUNT(*) AS n FROM income_regimes`).get();
    // Started after the current month: nothing to simulate; the body is still checked.
    expect(await call("POST", "/api/income/regimes/simulate", BASE)).toMatchObject({ status: 200, body: { simulated: null, expected_on: null, simulation_error: null } });
    expect(await call("POST", "/api/income/regimes/simulate", { ...BASE, currency: "usd" })).toMatchObject({ status: 400 });
    expect(db.prepare(`SELECT COUNT(*) AS n FROM income_regimes`).get()).toEqual(before);
  });
});

describe("regime short name", () => {
  const SHORT = "Corto Acme";
  const salaryNames = (month: string) =>
    salaryEvents("2097-05-10", { from: `${month}-01`, to: `${month}-28` })
      .events.filter((e) => e.name === SHORT || e.name === EMPLOYER)
      .map((e) => e.name);

  it("shows the short name on the projection and the calendar's salary events, else the legal name", () => {
    const r = regime({ short_name: ` ${SHORT} ` });
    expect(r.short_name).toBe(SHORT);
    expect(regimeDisplayName(r)).toBe(SHORT);
    const item = currentMonthIncomeProjection("2097-06-10", [])!.items[0]!;
    expect(item).toMatchObject({ employer_name: EMPLOYER, display_name: SHORT });
    expect(salaryNames(MONTH)).toEqual([SHORT]);

    updateIncomeRegime(r.id, { ...BASE, short_name: null });
    const plain = getIncomeRegime(r.id)!;
    expect(regimeDisplayName(plain)).toBe(EMPLOYER);
    expect(currentMonthIncomeProjection("2097-06-10", [])!.items[0]).toMatchObject({ employer_name: EMPLOYER, display_name: EMPLOYER });
    expect(salaryNames(MONTH)).toEqual([EMPLOYER]);
  });

  it("matches a payroll credit by the legal name, whatever the short name", () => {
    regime({ short_name: SHORT });
    const net = currentMonthIncomeProjection("2097-06-10", [])!.items[0]!.net;
    const credit = { movement_id: 1, received_on: "2097-06-20", description: `TRANSF DE ${EMPLOYER}`, amount_clp: Math.round(net * 1.1), amount_usd: null };
    expect(currentMonthIncomeProjection("2097-06-30", [credit])!.items[0]!.net_received).toBe(true);
    expect(currentMonthIncomeProjection("2097-06-30", [{ ...credit, description: `TRANSF DE ${SHORT}` }])!.items[0]!.net_received).toBe(false);
  });
});
