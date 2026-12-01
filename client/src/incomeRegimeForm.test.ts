import { describe, expect, it } from "vitest";
import {
  afpDisplayName,
  isLastSegmentRegime,
  payslipSegmentsNote,
  emptyRegimeForm,
  kindForSide,
  newRegimeLine,
  regimeFormToBody,
  regimeToForm,
  serverErrorField,
  type RegimeForm,
} from "./incomeRegimeForm";

const t = (key: string) => key;

function filled(): RegimeForm {
  return {
    ...emptyRegimeForm(),
    employerName: " Acme ",
    startsOn: "2026-09-01",
    baseSalaryText: "1500000",
    pensionFund: " Habitat ",
  };
}

describe("regimeFormToBody", () => {
  it("builds the body: trimmed, AFP key lowercase, pesos, no plan", () => {
    const r = regimeFormToBody(filled(), t);
    expect(r).toEqual({
      ok: true,
      body: expect.objectContaining({
        employer_name: "Acme",
        short_name: null,
        employer_rut: null,
        ends_on: null,
        base_salary: 1_500_000,
        pension_fund: "habitat",
        health_plan_amount: null,
        health_plan_currency: null,
        lines: [],
      }),
    });
  });

  it("sends the short name trimmed, null when blank, and reads it back for an edit", () => {
    expect(regimeFormToBody({ ...filled(), shortName: "  Acme  " }, t)).toMatchObject({ ok: true, body: { short_name: "Acme" } });
    expect(regimeFormToBody({ ...filled(), shortName: "  " }, t)).toMatchObject({ ok: true, body: { short_name: null } });
  });

  it("sends the end date for any contract: a resignation ends an indefinite one", () => {
    const base = { ...filled(), endsOn: "2027-03-01" };
    expect(regimeFormToBody(base, t)).toMatchObject({ ok: true, body: { contract_type: "indefinite", ends_on: "2027-03-01" } });
    expect(regimeFormToBody({ ...base, contractType: "fixed_term" }, t)).toMatchObject({
      ok: true,
      body: { ends_on: "2027-03-01" },
    });
    expect(regimeFormToBody({ ...base, endsOn: "" }, t)).toMatchObject({ ok: true, body: { ends_on: null } });
  });

  it("prices a plan in UF and rejects a missing or malformed amount per field", () => {
    expect(regimeFormToBody({ ...filled(), healthMode: "plan", healthPlanText: "3,5" }, t)).toMatchObject({
      ok: true,
      body: { health_plan_amount: expect.any(Number), health_plan_currency: "uf" },
    });
    const missing = regimeFormToBody({ ...filled(), healthMode: "plan" }, t);
    expect(missing).toMatchObject({ ok: false, errors: { health_plan_amount: "incomeRegime.errors.required" } });
    const bad = regimeFormToBody({ ...filled(), baseSalaryText: "12abc" }, t);
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.errors.base_salary).toBeTruthy();
  });

  it("maps line errors to their row and sends a taxable flag only on a haber", () => {
    const form = filled();
    form.lines = [
      { ...newRegimeLine("haber"), label: "Bono", amountText: "100000" },
      { ...newRegimeLine("descuento"), label: "", amountText: "0" },
    ];
    const r = regimeFormToBody(form, t);
    expect(r).toMatchObject({
      ok: false,
      errors: { "lines[1].label": "incomeRegime.errors.required", "lines[1].amount": "incomeRegime.errors.positive" },
    });
    form.lines[1] = { ...form.lines[1]!, label: "APV", amountText: "50000" };
    const ok = regimeFormToBody(form, t);
    expect(ok).toMatchObject({
      ok: true,
      body: { lines: [{ side: "haber", taxable: true }, { side: "descuento", taxable: null, kind: "voluntary_pension" }] },
    });
  });
});

describe("regimeToForm", () => {
  const stored = {
    jurisdiction: "cl" as const,
    employer_name: "Acme",
    short_name: null,
    employer_rut: null,
    starts_on: "2026-09-01",
    ends_on: "2027-03-01",
    pay_period: "monthly" as const,
    pay_day_rule: "last_business_day" as const,
    contract_type: "indefinite" as const,
    base_salary: 1_500_000,
    currency: "clp",
    gratification: "legal" as const,
    pension_fund: "uno",
    health_plan_amount: 85_000,
    health_plan_currency: "clp",
    lines: [{ position: 0, side: "descuento" as const, kind: "life_insurance", taxable: null, label: "Seguro", amount: 4_000, currency: "clp" }],
  };

  it("round-trips a peso plan, an end date on an indefinite contract and the stored currencies", () => {
    const r = regimeFormToBody(regimeToForm(stored), t);
    expect(r).toMatchObject({
      ok: true,
      body: {
        ends_on: "2027-03-01",
        contract_type: "indefinite",
        health_plan_amount: 85_000,
        health_plan_currency: "clp",
        currency: "clp",
        lines: [{ side: "descuento", taxable: null, currency: "clp", amount: 4_000 }],
      },
    });
  });

  it("prices a new plan in UF and a new line in pesos", () => {
    const form = { ...filled(), healthMode: "plan" as const, healthPlanText: "3,5", lines: [{ ...newRegimeLine("haber"), label: "Bono", amountText: "1000" }] };
    expect(regimeFormToBody(form, t)).toMatchObject({
      ok: true,
      body: { health_plan_currency: "uf", lines: [{ currency: "clp" }] },
    });
  });

  it("round-trips a stored regime into the body it came from", () => {
    const form = regimeToForm({
      jurisdiction: "cl",
      employer_name: "Acme",
      short_name: null,
      employer_rut: null,
      starts_on: "2026-09-01",
      ends_on: null,
      pay_period: "monthly",
      pay_day_rule: "last_business_day",
      contract_type: "indefinite",
      base_salary: 1_500_000,
      currency: "clp",
      gratification: "none",
      pension_fund: "uno",
      health_plan_amount: 2.5,
      health_plan_currency: "uf",
      lines: [{ position: 0, side: "haber", kind: "bonus", taxable: false, label: "Bono", amount: 1000, currency: "clp" }],
    });
    expect(form.healthMode).toBe("plan");
    expect(regimeFormToBody(form, t)).toMatchObject({
      ok: true,
      body: { gratification: "none", health_plan_amount: 2.5, lines: [{ kind: "bonus", taxable: false, amount: 1000 }] },
    });
  });

  it("leaves the AFP empty when the prefill has none", () => {
    const form = regimeToForm({
      jurisdiction: "cl",
      employer_name: "A",
      short_name: null,
      employer_rut: null,
      starts_on: "2026-01-01",
      ends_on: null,
      pay_period: "monthly",
      pay_day_rule: "last_business_day",
      contract_type: "indefinite",
      base_salary: 1,
      currency: "clp",
      gratification: "legal",
      pension_fund: null,
      health_plan_amount: null,
      health_plan_currency: null,
      lines: [],
    });
    expect(form.pensionFund).toBe("");
  });
});

describe("helpers", () => {
  it("afpDisplayName capitalises a key", () => {
    expect(afpDisplayName("planvital")).toBe("Planvital");
    expect(afpDisplayName("")).toBe("");
  });

  it("serverErrorField reads the field a server message starts with", () => {
    expect(serverErrorField("pension_fund: xx has no worker rate")).toBe("pension_fund");
    expect(serverErrorField("lines[2].amount must be positive")).toBe("lines[2].amount");
    expect(serverErrorField("health_plan_currency: a plan is priced in UF")).toBe("health_plan_amount");
    expect(serverErrorField("something else")).toBeNull();
  });

  it("kindForSide keeps a kind its side takes", () => {
    expect(kindForSide("haber", "allowance")).toBe("allowance");
    expect(kindForSide("descuento", "allowance")).toBe("voluntary_pension");
  });
});

describe("payslip segments", () => {
  const tt = (key: string, opts?: Record<string, unknown>) => `${key}:${opts?.days}`;
  it("words several contracts in order and nothing for one", () => {
    expect(
      payslipSegmentsNote(tt, [
        { contract_type: "fixed_term", days_paid: 7 },
        { contract_type: "indefinite", days_paid: 23 },
      ]),
    ).toBe("incomeRegime.segmentDays.fixed_term:7 + incomeRegime.segmentDays.indefinite:23");
    expect(payslipSegmentsNote(tt, [{ contract_type: "indefinite", days_paid: 30 }])).toBeNull();
  });
  it("is last only for the final segment's regime", () => {
    const segs = [{ regime_id: 1 }, { regime_id: 2 }];
    expect(isLastSegmentRegime(segs, 2)).toBe(true);
    expect(isLastSegmentRegime(segs, 1)).toBe(false);
  });
});
