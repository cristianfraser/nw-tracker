import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import express from "express";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { payrollParametersKind } from "nw-tracker-contracts";
import { cacheKeyFlowsInputs, cacheKeyFlowsOverview } from "./cacheFamilies.js";
import { aggregationCacheHasForTest, clearAggregationCache, ensureCacheFresh, getAggregationCached } from "./cacheRegistry.js";
import { db } from "./db.js";
import { currentMonthIncomeProjection, type ProjectionIncomeLine } from "./incomeProjection.js";
import {
  activeRegimesForMonth,
  createIncomeRegime,
  deleteIncomeRegime,
  expectedPayDay,
  getIncomeRegime,
  regimePaysMonth,
  simulateRegimePayslip,
  updateIncomeRegime,
  type IncomeRegimeInput,
} from "./incomeRegimes.js";
import { InputError } from "./inputError.js";
import { applyPayrollParameters } from "./payrollParametersApply.js";
import { registerIncomeRegimeRoutes } from "./routes/incomeRegimes.js";
import { RegimeSimulationError } from "./simulatedPayslip.js";

// Far-future months of the Vitest person's database: June 2097 ends on a Sunday, so its pay day is Friday the 28th.
const PARAMS_MONTH = "2097-05";
const MONTH = "2097-06";
const PAY_DAY = "2097-06-28";
const EMPLOYER = "VITEST REGIMEN SPA";
const PAYSLIP_DOC = "vitest-income-regimes/2097-06.pdf";

const BASE: IncomeRegimeInput = {
  employer_name: EMPLOYER,
  employer_rut: null,
  starts_on: "2097-01-01",
  contract_type: "indefinite",
  base_salary: 1_000_000,
  currency: "clp",
  gratification: "none",
  pension_fund: "uno",
};

const regime = (over: Partial<IncomeRegimeInput> = {}) => createIncomeRegime({ ...BASE, ...over });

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

  it("a regime pays a month's salary when started by its pay day and not ended before it", () => {
    expect(expectedPayDay(MONTH)).toBe(PAY_DAY);
    expect(regimePaysMonth({ starts_on: "2097-06-10", ends_on: null }, MONTH)).toBe(true);
    expect(regimePaysMonth({ starts_on: PAY_DAY, ends_on: null }, MONTH)).toBe(true);
    expect(regimePaysMonth({ starts_on: "2097-06-29", ends_on: null }, MONTH)).toBe(false);
    expect(regimePaysMonth({ starts_on: "2097-01-01", ends_on: "2097-06-27" }, MONTH)).toBe(false);
    expect(regimePaysMonth({ starts_on: "2097-01-01", ends_on: PAY_DAY }, MONTH)).toBe(true);
    const midMonth = regime({ starts_on: "2097-06-10" });
    regime({ employer_name: `${EMPLOYER} FIJO`, contract_type: "fixed_term", ends_on: "2097-06-15" });
    expect(activeRegimesForMonth(MONTH).map((r) => r.id)).toEqual([midMonth.id]);
  });

  it("simulates with the newest parameters month on or before the month", () => {
    const r = regime();
    const p = simulateRegimePayslip(r, MONTH);
    expect(p).toMatchObject({ period_month: MONTH, pay_day: PAY_DAY, gross: 1_000_000, net: 819_100 });
    expect(() => simulateRegimePayslip(r, "1990-01")).toThrow(RegimeSimulationError);
    expect(() => simulateRegimePayslip(r, "1990-01")).toThrow(/no payroll parameters on or before 1990-01/);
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
  });
  const insertPayslip = (employer_name: string, employer_rut: string | null = null, doc = PAYSLIP_DOC) =>
    db
      .prepare(`INSERT INTO payroll_work_earnings (period_month, employer_name, employer_rut, earning_type, liquido, source_pdf) VALUES (?, ?, ?, 'salary', ?, ?)`)
      .run(MONTH, employer_name, employer_rut, NET, doc);

  it("is null when no regime pays this month", () => {
    regime({ starts_on: "2097-07-01" });
    expect(currentMonthIncomeProjection("2097-06-10", [])).toBeNull();
  });

  it("projects the whole simulated salary before anything arrives", () => {
    const r = regime();
    const p = currentMonthIncomeProjection("2097-06-10", [])!;
    expect(p).toMatchObject({ period_month: MONTH, income: NET + EXPENSES + DEPOSITS, expenses: EXPENSES, deposits: DEPOSITS, errors: [] });
    expect(p.items).toHaveLength(1);
    expect(p.items[0]).toMatchObject({ regime_id: r.id, employer_name: EMPLOYER, expected_on: PAY_DAY, late: false, net_received: false });
    expect(p.items[0]!.payslip.net).toBe(NET);
  });

  it("an APV is projected income, never a projected deposit", () => {
    regime({ lines: [{ side: "descuento", kind: "voluntary_pension", label: "APV", amount: 20_000, currency: "clp" }] });
    const p = currentMonthIncomeProjection("2097-06-10", [])!;
    expect(p.items[0]!.payslip).toMatchObject({ net: NET - 20_000, voluntary_savings: 20_000, payroll_savings: DEPOSITS });
    expect(p.items[0]).toMatchObject({ income: NET + EXPENSES + DEPOSITS, expenses: EXPENSES, deposits: DEPOSITS });
  });

  it("a credit near the net clears it, any day of the month: named within 20 %, unnamed within 2 %", () => {
    regime();
    const received = (line: ProjectionIncomeLine, today = "2097-06-30") => currentMonthIncomeProjection(today, [line])!.items[0]!;
    expect(received(credit("2097-06-03", `TRANSF DE ${EMPLOYER}`, Math.round(NET * 0.85)))).toMatchObject({
      net_received: true,
      late: false,
      income: EXPENSES + DEPOSITS,
    });
    expect(received(credit("2097-06-29", "ABONO REMUNERACIONES", Math.round(NET * 1.15))).net_received).toBe(true);
    expect(received(credit("2097-06-28", "TRANSF DE PAGOS NOMINA SPA", Math.round(NET * 0.99))).net_received).toBe(true);
    expect(received(credit("2097-06-28", "TRANSF DE PAGOS NOMINA SPA", Math.round(NET * 0.9)))).toMatchObject({ net_received: false, late: true });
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

  it("sums two regimes and leaves out a fixed term that ended before pay day", () => {
    regime();
    regime({ employer_name: `${EMPLOYER} DOS`, contract_type: "fixed_term" });
    regime({ employer_name: `${EMPLOYER} TERMINADO`, contract_type: "fixed_term", ends_on: "2097-06-20" });
    const p = currentMonthIncomeProjection("2097-06-10", [])!;
    expect(p.items.map((i) => i.employer_name)).toEqual([EMPLOYER, `${EMPLOYER} DOS`]);
    // The fixed term: no unemployment (6.000 less deposits, 6.000 more net).
    expect(p.items[1]).toMatchObject({ income: NET + 6_000 + EXPENSES + DEPOSITS - 6_000, expenses: EXPENSES, deposits: DEPOSITS - 6_000 });
    expect(p.income).toBe(p.items[0]!.income + p.items[1]!.income);
    expect(p.deposits).toBe(DEPOSITS + DEPOSITS - 6_000);
  });

  it("reports a regime the month's data cannot simulate and keeps the others", () => {
    const ok = regime();
    const broken = regime({ employer_name: `${EMPLOYER} ROTO` });
    // An AFP the parameters month used publishes no rate for (validated against the newest month only when saved).
    db.prepare(`UPDATE income_regimes SET pension_fund = 'sinfondo' WHERE id = ?`).run(broken.id);
    const p = currentMonthIncomeProjection("2097-06-10", [])!;
    expect(p.items.map((i) => i.regime_id)).toEqual([ok.id]);
    expect(p.errors).toEqual([
      { regime_id: broken.id, employer_name: `${EMPLOYER} ROTO`, code: "no_pension_rate", message: expect.stringMatching(/no sinfondo rate/) },
    ]);
    // Only errors: still a projection, so the reader can say why.
    deleteIncomeRegime(ok.id);
    const alone = currentMonthIncomeProjection("2097-06-10", [])!;
    expect(alone).toMatchObject({ items: [], income: 0, errors: [{ regime_id: broken.id }] });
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

  it("prefills from the newest payslip, or says why it cannot", async () => {
    const insert = (month: string, doc: string) =>
      Number(
        db
          .prepare(
            `INSERT INTO payroll_work_earnings (period_month, employer_name, employer_rut, earning_type, liquido, source_pdf, pension_fund, total_imponible_clp, uf_mes)
             VALUES (?, 'VITEST REGIMEN PREFILL SPA', NULL, 'salary', 900000, ?, 'uno', 1000000, 40000)`
          )
          .run(month, doc).lastInsertRowid
      );
    const line = db.prepare(`INSERT INTO payslip_lines (payslip_id, position, side, section, label, amount, kind) VALUES (?, ?, ?, ?, ?, ?, ?)`);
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

  it("previews a regime's payslip without storing it", async () => {
    const before = db.prepare(`SELECT COUNT(*) AS n FROM income_regimes`).get();
    // Started after the current month: nothing to simulate; the body is still checked.
    expect(await call("POST", "/api/income/regimes/simulate", BASE)).toMatchObject({ status: 200, body: { simulated: null, expected_on: null, simulation_error: null } });
    expect(await call("POST", "/api/income/regimes/simulate", { ...BASE, currency: "usd" })).toMatchObject({ status: 400 });
    expect(db.prepare(`SELECT COUNT(*) AS n FROM income_regimes`).get()).toEqual(before);
  });
});
