import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { db } from "./db.js";
import { snapshotTables } from "./test/snapshotTables.js";
import {
  buildDeptoPaymentScenarioRows,
  computeMortgageScenarioPaymentUf,
  lastLedgerCuotaScheduleMonth,
  mortgageScheduleMonthForCuota,
  nextAgreedCuota,
  nextCuotaOfLedger,
} from "./mortgageScenarioPayments.js";
import type { DeptoMortgageSheetRow } from "./deptoDividendosLedger.js";

// Fixed uf_daily rows so payment_clp assertions don't drift with the daily UF sync.
const restoreTables = snapshotTables(["uf_daily"]);
afterAll(() => restoreTables());

const UF_ON_APR_11 = 38_000;
const UF_ON_MAY_11 = 38_100;

beforeAll(() => {
  db.prepare(`DELETE FROM uf_daily`).run();
  const ins = db.prepare(`INSERT INTO uf_daily (date, clp_per_uf) VALUES (?, ?)`);
  ins.run("2026-04-11", UF_ON_APR_11);
  ins.run("2026-05-11", UF_ON_MAY_11);
});

function sheetRow(overrides: Partial<DeptoMortgageSheetRow>): DeptoMortgageSheetRow {
  return {
    cuota: "1",
    loan_currency: "uf",
    payment_currency: "clp",
    occurred_on: "2026-04-20",
    pago_clp: 0,
    pago_uf: null,
    pct_dividendo: null,
    uf_clp_day: null,
    mm_pct: null,
    yy_pct: null,
    tasa_plus: null,
    credito_restante_uf: null,
    owed_uf: null,
    pct_credito_uf: null,
    restante_clp: null,
    pct_de_total: null,
    delta_credito_clp: null,
    valor_neto_uf: null,
    valor_neto_clp: null,
    pagado_neto_uf: null,
    delta_valor_neto_clp: null,
    valor_vivienda_uf: null,
    valor_vivienda_clp: null,
    min_uf: null,
    max_uf: null,
    incendio_clp: null,
    incendio_uf: null,
    desgravamen_clp: null,
    desgravamen_uf: null,
    total_seguros_uf: null,
    total_seguros_clp: null,
    seguros_interes_uf: null,
    seguros_interes_clp: null,
    amortizacion_total_uf: null,
    amortizacion_total_clp: null,
    amortizacion_clp: null,
    amortizacion_uf: null,
    amortizacion_ext_clp: null,
    amortizacion_ext_uf: null,
    interes_clp: null,
    interes_uf: null,
    delta_credito_amort_clp: null,
    interes_oculto_clp: null,
    interes_oculto_b_clp: null,
    interes_real_clp: null,
    interes_calculado_uf: null,
    amort_interes_text: null,
    pago_acumulado_clp: null,
    amort_acum_clp: null,
    interes_acum_clp: null,
    prepayment_charge_clp: null,
    prepayment_charge_uf: null,
    ...overrides,
  };
}

/** No months of grace, and a lender that charges on the balance it states. */
const PLAIN = { grace_cuotas: 0, first_cuota_number: null as number | null, charged_outside_balance: 0 };

describe("mortgage schedule", () => {
  it("schedules cuota N by month offset from the first numeric cuota", () => {
    expect(mortgageScheduleMonthForCuota("2021-08", 2, 2)).toBe("2021-08");
    expect(mortgageScheduleMonthForCuota("2021-08", 2, 14)).toBe("2022-08");
    // Cuotas before the anchor are not on the schedule.
    expect(mortgageScheduleMonthForCuota("2021-08", 2, 1)).toBeNull();
  });

  it("counts from the first payment, never the pie, and takes the loan's own day", () => {
    const pie = { cuota: "pie", occurred_on: "2026-11-15" };
    const ledger = [pie, { cuota: "1", occurred_on: "2026-12-20" }, { cuota: "2", occurred_on: "2027-01-19" }];
    const day = (cuota_day: number, first_cuota_on: string | null = null) => ({ cuota_day, first_cuota_on });
    expect(lastLedgerCuotaScheduleMonth(ledger, day(5))).toBe("2027-01");
    expect(nextCuotaOfLedger(ledger, day(5))).toEqual({ cuota: 3, due_on: "2027-02-05" });
    // A day February does not have is its last one.
    expect(nextCuotaOfLedger(ledger, day(31))).toEqual({ cuota: 3, due_on: "2027-02-28" });
    expect(nextCuotaOfLedger([pie], day(5))).toBeNull();
    expect(lastLedgerCuotaScheduleMonth(ledger, { cuota_day: null, first_cuota_on: null })).toBeNull();
  });

  it("counts from the stated day of the first cuota, not from when it was paid", () => {
    // Cuota 1, due from 11 December, was paid in January.
    const late = [{ cuota: "pie", occurred_on: "2026-11-15" }, { cuota: "1", occurred_on: "2027-01-05" }, { cuota: "2", occurred_on: "2027-01-20" }];
    const next = (first_cuota_on: string | null) => nextCuotaOfLedger(late, { cuota_day: 11, first_cuota_on });
    expect(next(null)).toEqual({ cuota: 3, due_on: "2027-03-11" });
    // The day its window opens and the day it closes are of the same cuota.
    for (const day of ["2026-12-11", "2027-01-10"]) expect(next(day)).toEqual({ cuota: 3, due_on: "2027-02-11" });
    // Stating what the ledger already implies moves nothing.
    expect(next("2027-01-11")).toEqual(next(null));
    // The ledger was opened after the first cuota, so it does not have it: it counts from its own first.
    expect(next("2020-01-11")).toEqual(next(null));
  });

  describe("a stated first cuota and when the ledger opened", () => {
    const VARIABLE = { payment_type: "variable" as const, ...PLAIN, annual_rate: 0.06, term_cuotas: 360 };
    const FIXED = { payment_type: "fixed" as const, agreed_payment: 12.5, agreed_payment_outdated_by: null, term_cuotas: 360, ...PLAIN };
    /** The next cuota's day, which a variable and a fixed loan must agree on. */
    function nextDueOn(opened: string, paid: string[], first_cuota_on: string | null, cuota_day = 11, firstCuota = 2): string {
      const rows = [
        sheetRow({ cuota: "pie", occurred_on: opened }),
        ...paid.map((occurred_on, i) => sheetRow({ cuota: String(firstCuota + i), occurred_on, credito_restante_uf: 1000 })),
      ];
      const day = { cuota_day, first_cuota_on };
      const variable = buildDeptoPaymentScenarioRows(rows, { ...VARIABLE, ...day }).at(-1)!;
      const fixed = nextAgreedCuota(rows, { ...FIXED, ...day })!;
      expect(variable).toMatchObject({ is_next_payment: true, cuota: String(fixed.cuota), occurred_on: fixed.due_on });
      return fixed.due_on;
    }

    // The first and the last day of one window (11 November to 10 December), so of one cuota.
    it.each(["2026-11-11", "2026-12-10"])("first cuota stated on %s", (stated) => {
      // Opened inside the window and first paid after it: that cuota was paid before the ledger opened.
      expect(nextDueOn("2026-11-20", ["2026-12-15"], stated)).toBe("2027-01-11");
      expect(nextDueOn("2026-11-20", ["2026-12-15", "2027-01-12"], stated)).toBe("2027-02-11");
      // Opened inside the window and paid in it, a few days into the next month too: it is the stated cuota.
      expect(nextDueOn("2026-11-20", ["2026-11-25"], stated)).toBe("2026-12-11");
      expect(nextDueOn("2026-11-20", ["2026-12-05"], stated)).toBe("2026-12-11");
      // Opened before the window: the ledger cannot have missed it, so a late payment is still of it.
      expect(nextDueOn("2026-11-05", ["2026-12-05"], stated)).toBe("2026-12-11");
      expect(nextDueOn("2026-11-05", ["2026-12-15"], stated)).toBe("2026-12-11");
      // Opened long after it.
      expect(nextDueOn("2028-03-01", ["2028-03-15"], stated)).toBe("2028-04-11");
    });

    it("with none stated, counts from the month of the first cuota paid", () => {
      expect(nextDueOn("2026-11-20", ["2026-12-15"], null)).toBe("2027-01-11");
      expect(nextDueOn("2026-11-20", ["2027-01-05"], null)).toBe("2027-02-11");
    });

    it.each([
      [29, "2027-01-29", "2027-02-27"],
      [30, "2027-01-30", "2027-02-27"],
      [31, "2027-01-31", "2027-02-27"],
    ])("cuota day %i, whose window ends before February's last day", (cuotaDay, opens, closes) => {
      for (const stated of [opens, closes]) {
        expect(nextDueOn("2027-02-05", ["2027-02-20"], stated, cuotaDay)).toBe("2027-02-28");
        expect(nextDueOn("2027-02-05", ["2027-02-28"], stated, cuotaDay)).toBe(`2027-03-${cuotaDay}`);
      }
    });

    it("a prepayment before the first cuota is not that cuota", () => {
      const prepaid = [
        { cuota: "pie", occurred_on: "2026-11-20" },
        { cuota: "prepago-1", occurred_on: "2026-11-25" },
        { cuota: "2", occurred_on: "2026-12-15" },
      ];
      for (const first_cuota_on of [null, "2026-11-11", "2026-12-10"]) {
        expect(nextCuotaOfLedger(prepaid, { cuota_day: 11, first_cuota_on })).toEqual({ cuota: 3, due_on: "2027-01-11" });
      }
    });
  });
});

describe("computeMortgageScenarioPaymentUf (French amortization + seguros)", () => {
  // Constants hand-derived from bal·r/(1−(1+r)^−left) + seguros, r = 1.06^(1/12) − 1.
  it("matches the sheet formula for known inputs", () => {
    expect(computeMortgageScenarioPaymentUf(1000, 362, 0.5, 0.06)).toBe(6.38172);
    expect(computeMortgageScenarioPaymentUf(500, 51, 0, 0.06)).toBe(11.09482);
  });

  it("shorter plazo means a higher payment for the same balance", () => {
    const p30 = computeMortgageScenarioPaymentUf(2000, 339, 1.2, 0.06)!;
    const p5 = computeMortgageScenarioPaymentUf(2000, 39, 1.2, 0.06)!;
    expect(p30).toBe(13.26035);
    expect(p5).toBe(57.62785);
    expect(p5).toBeGreaterThan(p30);
  });

  it("returns null for exhausted balances or with no cuota left", () => {
    expect(computeMortgageScenarioPaymentUf(0, 362, 0.5, 0.06)).toBeNull();
    expect(computeMortgageScenarioPaymentUf(-10, 362, 0.5, 0.06)).toBeNull();
    expect(computeMortgageScenarioPaymentUf(1000, -37, 0, 0.06)).toBeNull();
  });
});

describe("buildDeptoPaymentScenarioRows", () => {
  const TERMS = { payment_type: "variable" as const, cuota_day: 11, first_cuota_on: null, ...PLAIN, annual_rate: 0.06, term_cuotas: 360 };
  const ledger: DeptoMortgageSheetRow[] = [
    sheetRow({ cuota: "pie", occurred_on: "2026-03-15" }),
    sheetRow({
      cuota: "1",
      occurred_on: "2026-04-20",
      credito_restante_uf: 1000,
      amortizacion_uf: 2,
      total_seguros_uf: 0.5,
      max_uf: 80.5,
    }),
    sheetRow({
      cuota: "2",
      occurred_on: "2026-05-19",
      credito_restante_uf: 998,
      amortizacion_uf: 2,
      total_seguros_uf: 0.5,
      max_uf: 80.7,
    }),
  ];

  it("returns [] without numeric cuotas", () => {
    expect(buildDeptoPaymentScenarioRows([], TERMS)).toEqual([]);
    expect(
      buildDeptoPaymentScenarioRows([sheetRow({ cuota: "pie", occurred_on: "2026-03-15" })], TERMS)
    ).toEqual([]);
  });

  it("emits historical rows on the day-11 schedule plus a projected next row", () => {
    const rows = buildDeptoPaymentScenarioRows(ledger, TERMS);
    expect(rows).toHaveLength(3);

    const [r1, r2, next] = rows as [
      (typeof rows)[number],
      (typeof rows)[number],
      (typeof rows)[number],
    ];
    expect(r1.cuota).toBe("1");
    expect(r1.occurred_on).toBe("2026-04-11");
    expect(r1.is_next_payment).toBeUndefined();
    expect(r2.cuota).toBe("2");
    expect(r2.occurred_on).toBe("2026-05-11");

    expect(next.cuota).toBe("3");
    expect(next.is_next_payment).toBe(true);
    // Cuota 3's own schedule day, whatever today is.
    expect(next.occurred_on).toBe("2026-06-11");
  });

  it("computes payments from balance-before-payment; min = the loan's own term", () => {
    const rows = buildDeptoPaymentScenarioRows(ledger, TERMS);
    const r1 = rows[0]!;
    // Balance before cuota 1 = restante after (1000) + amortización (2).
    const expectedMinUf = computeMortgageScenarioPaymentUf(1002, 360, 0.5, 0.06);
    expect(r1.min_payment_uf).toBe(expectedMinUf);
    expect(r1.min_payment_clp).toBe(Math.round(expectedMinUf! * UF_ON_APR_11));
    // The other terms are the ones shorter than the loan's own.
    expect(r1.scenarios.map((s) => s.term)).toEqual([25, 20, 15, 12, 10, 5, "max"]);
    const t5 = r1.scenarios.find((s) => s.term === 5)!;
    expect(t5.payment_uf).toBe(computeMortgageScenarioPaymentUf(1002, 60, 0.5, 0.06));
  });

  it("max is the bank's posted cuota máxima, not an amortization term", () => {
    const rows = buildDeptoPaymentScenarioRows(ledger, TERMS);
    const maxOf = (r: (typeof rows)[number]) => r.scenarios.find((s) => s.term === "max")!;
    expect(maxOf(rows[0]!)).toEqual({ term: "max", payment_uf: 80.5, payment_clp: Math.round(80.5 * UF_ON_APR_11) });
    expect(maxOf(rows[1]!).payment_uf).toBe(80.7);
    // The projected row holds the last posted máxima, at the latest UF.
    expect(maxOf(rows[2]!)).toEqual({ term: "max", payment_uf: 80.7, payment_clp: Math.round(80.7 * UF_ON_MAY_11) });
  });

  it("max is empty when the cuota has no posted máxima", () => {
    const rows = buildDeptoPaymentScenarioRows(ledger.map((r) => ({ ...r, max_uf: null })), TERMS);
    for (const r of rows) {
      expect(r.scenarios.find((s) => s.term === "max")).toEqual({ term: "max", payment_uf: null, payment_clp: null });
    }
  });

  it("projects the next payment from the balance after the ledger's last row at the latest UF", () => {
    const rows = buildDeptoPaymentScenarioRows(ledger, TERMS);
    const next = rows[2]!;
    // Next row uses credito_restante_uf as-is (no amortización add-back), payment number 3.
    const expectedUf = computeMortgageScenarioPaymentUf(998, 358, 0.5, 0.06);
    expect(next.min_payment_uf).toBe(expectedUf);
    // Latest uf_daily row on-or-before the projected date is 2026-05-11.
    expect(next.min_payment_clp).toBe(Math.round(expectedUf! * UF_ON_MAY_11));
  });

  it("a prepayment after the last cuota: the next cuota is computed on what is owed after it, the rest as before", () => {
    const prepago = sheetRow({ cuota: "prepago 1", occurred_on: "2026-05-25", credito_restante_uf: 798, amortizacion_ext_uf: 200 });
    const rows = buildDeptoPaymentScenarioRows([...ledger, prepago], TERMS);
    const before = buildDeptoPaymentScenarioRows(ledger, TERMS);
    expect(rows.slice(0, 2)).toEqual(before.slice(0, 2));
    const next = rows[2]!;
    expect(next).toMatchObject({ cuota: "3", occurred_on: "2026-06-11", is_next_payment: true });
    expect(next.min_payment_uf).toBe(computeMortgageScenarioPaymentUf(798, 358, 0.5, 0.06));
    expect(next.min_payment_uf).toBeLessThan(before[2]!.min_payment_uf!);
    for (const term of [25, 20, 15, 12, 10, 5] as const) {
      expect(next.scenarios.find((s) => s.term === term)!.payment_uf).toBe(computeMortgageScenarioPaymentUf(798, term * 12 - 3 + 1, 0.5, 0.06));
    }
    expect(next.scenarios.at(-1)).toEqual(before[2]!.scenarios.at(-1));
    // With no balance stated after it there is no figure, never the one from before it.
    const unstated = buildDeptoPaymentScenarioRows([...ledger, { ...prepago, credito_restante_uf: null }], TERMS)[2]!;
    expect(unstated.min_payment_uf).toBeNull();
  });

  it("a prepayment on the last cuota's own day: the next cuota starts from the later of the two", () => {
    const paidFirst = sheetRow({ cuota: "prepago 1", occurred_on: "2026-05-19", credito_restante_uf: 800, amortizacion_ext_uf: 200 });
    const paidLast = { ...paidFirst, credito_restante_uf: 798 };
    const min = (rows: DeptoMortgageSheetRow[]) => buildDeptoPaymentScenarioRows(rows, TERMS)[2]!.min_payment_uf;
    const expected = computeMortgageScenarioPaymentUf(798, 358, 0.5, 0.06);
    expect(min([ledger[0]!, ledger[1]!, paidFirst, { ...ledger[2]!, credito_restante_uf: 798 }])).toBe(expected);
    expect(min([...ledger, paidLast])).toBe(expected);
  });

  it("the lender's quote of the next cuota replaces its minimum and maximum, marked quoted", () => {
    const rows = buildDeptoPaymentScenarioRows(ledger, TERMS, { cuota: 3, min_uf: 10.25, max_uf: 79.5 });
    const next = rows[2]!;
    expect(next.quoted).toBe(true);
    expect(next.min_payment_uf).toBe(10.25);
    expect(next.min_payment_clp).toBe(Math.round(10.25 * UF_ON_MAY_11));
    expect(next.scenarios.find((s) => s.term === "max")).toEqual({ term: "max", payment_uf: 79.5, payment_clp: Math.round(79.5 * UF_ON_MAY_11) });
    // The term columns stay projections, and the historical rows are untouched.
    expect(next.scenarios.find((s) => s.term === 5)).toEqual(buildDeptoPaymentScenarioRows(ledger, TERMS)[2]!.scenarios.find((s) => s.term === 5));
    expect(rows[1]!.quoted).toBeUndefined();
  });

  it("a quote of another cuota is ignored", () => {
    const rows = buildDeptoPaymentScenarioRows(ledger, TERMS, { cuota: 7, min_uf: 10.25, max_uf: 79.5 });
    expect(rows[2]!.quoted).toBeUndefined();
    expect(rows[2]!.min_payment_uf).toBe(computeMortgageScenarioPaymentUf(998, 358, 0.5, 0.06));
  });

  it("two loans at other rates and terms: each minimum is its own annuity, beside the terms shorter than its own", () => {
    const next = (terms: { annual_rate: number; term_cuotas: number }) => buildDeptoPaymentScenarioRows(ledger, { ...TERMS, ...terms })[2]!;
    const short = next({ annual_rate: 0.03, term_cuotas: 240 });
    expect(short.min_payment_uf).toBe(computeMortgageScenarioPaymentUf(998, 238, 0.5, 0.03));
    expect(short.scenarios.map((s) => s.term)).toEqual([15, 12, 10, 5, "max"]);
    expect(short.min_payment_uf).not.toBe(next(TERMS).min_payment_uf);
    // At no interest it is the balance over the cuotas left.
    expect(computeMortgageScenarioPaymentUf(1000, 100, 1, 0)).toBe(11);
  });

  it("without a rate no term is computed, without a term no minimum; the lender's quote needs neither", () => {
    const noRate = buildDeptoPaymentScenarioRows(ledger, { ...TERMS, annual_rate: null, term_cuotas: 360 });
    expect(noRate.map((r) => r.min_payment_uf)).toEqual([null, null, null]);
    expect(noRate[2]!.scenarios.filter((s) => s.payment_uf != null).map((s) => s.term)).toEqual(["max"]);
    const noTerm = buildDeptoPaymentScenarioRows(ledger, { ...TERMS, annual_rate: 0.06, term_cuotas: null })[2]!;
    expect(noTerm.min_payment_uf).toBeNull();
    expect(noTerm.scenarios.find((s) => s.term === 5)?.payment_uf).toBe(computeMortgageScenarioPaymentUf(998, 58, 0.5, 0.06));
    const quoted = buildDeptoPaymentScenarioRows(ledger, { ...TERMS, annual_rate: null, term_cuotas: null }, { cuota: 3, min_uf: 10.25, max_uf: 79.5 })[2]!;
    expect(quoted).toMatchObject({ quoted: true, min_payment_uf: 10.25 });
  });

  it("another cuota day moves the schedule, and months of grace the cuotas the minimum is spread over", () => {
    const rows = buildDeptoPaymentScenarioRows(ledger, { ...TERMS, cuota_day: 5 });
    expect(rows.map((r) => r.occurred_on)).toEqual(["2026-04-05", "2026-05-05", "2026-06-05"]);
    expect(rows[2]!.min_payment_uf).toBe(computeMortgageScenarioPaymentUf(998, 358, 0.5, 0.06));
    const next = (terms: Partial<typeof TERMS>) => buildDeptoPaymentScenarioRows(ledger, { ...TERMS, ...terms })[2]!;
    // Four months of grace of the 360: a lender that starts at 1 after them has cuota 3 in the term's seventh month.
    expect(next({ grace_cuotas: 4, first_cuota_number: 1 }).min_payment_uf).toBe(computeMortgageScenarioPaymentUf(998, 354, 0.5, 0.06));
    // A lender that numbers them calls that same cuota 7.
    const numbered = ledger.map((r) => (r.cuota === "pie" ? r : { ...r, cuota: String(Number(r.cuota) + 4) }));
    const seventh = buildDeptoPaymentScenarioRows(numbered, { ...TERMS, grace_cuotas: 4, first_cuota_number: 5 })[2]!;
    expect(seventh).toMatchObject({ cuota: "7", min_payment_uf: computeMortgageScenarioPaymentUf(998, 354, 0.5, 0.06) });
    // A 5-year column counts the same months.
    expect(seventh.scenarios.find((s) => s.term === 5)!.payment_uf).toBe(computeMortgageScenarioPaymentUf(998, 54, 0.5, 0.06));
  });

  it("works every minimum out on the balance and what is charged on beyond it", () => {
    const rows = buildDeptoPaymentScenarioRows(ledger, { ...TERMS, charged_outside_balance: 7.25 });
    expect(rows.map((r) => r.min_payment_uf)).toEqual([
      computeMortgageScenarioPaymentUf(1009.25, 360, 0.5, 0.06),
      computeMortgageScenarioPaymentUf(1007.25, 359, 0.5, 0.06),
      computeMortgageScenarioPaymentUf(1005.25, 358, 0.5, 0.06),
    ]);
  });

  it("computes nothing without what it needs: no row without the type or the day, no figure without the grace data", () => {
    expect(buildDeptoPaymentScenarioRows(ledger, { ...TERMS, payment_type: null })).toEqual([]);
    expect(buildDeptoPaymentScenarioRows(ledger, { ...TERMS, cuota_day: null })).toEqual([]);
    for (const missing of [{ grace_cuotas: null }, { charged_outside_balance: null }, { grace_cuotas: 4, first_cuota_number: null }]) {
      const next = buildDeptoPaymentScenarioRows(ledger, { ...TERMS, ...missing })[2]!;
      expect(next.min_payment_uf).toBeNull();
      expect(next.scenarios.filter((c) => c.payment_uf != null).map((c) => c.term)).toEqual(["max"]);
    }
  });

  it("a fixed payment has no scenario, and its next cuota is the agreed payment until the term or the debt ends", () => {
    const fixed = { payment_type: "fixed" as const, cuota_day: 11, first_cuota_on: null, agreed_payment: 12.5, agreed_payment_outdated_by: null, term_cuotas: 360, ...PLAIN };
    expect(buildDeptoPaymentScenarioRows(ledger, { ...TERMS, ...fixed })).toEqual([]);
    expect(nextAgreedCuota(ledger, fixed)).toMatchObject({ cuota: 3, due_on: "2026-06-11", payment_uf: 12.5, payment_clp: Math.round(12.5 * UF_ON_MAY_11) });
    expect(nextAgreedCuota(ledger, { ...fixed, term_cuotas: 2 })).toBeNull();
    // Numbered from 1 after a month of grace, a term of 3 ends with cuota 2; numbering it, with cuota 3.
    expect(nextAgreedCuota(ledger, { ...fixed, term_cuotas: 3, grace_cuotas: 1, first_cuota_number: 1 })).toBeNull();
    expect(nextAgreedCuota(ledger, { ...fixed, term_cuotas: 3, grace_cuotas: 1, first_cuota_number: 2 })).not.toBeNull();
    expect(nextAgreedCuota(ledger.map((r) => ({ ...r, credito_restante_uf: 0 })), fixed)).toBeNull();
    expect(nextAgreedCuota(ledger, { ...fixed, agreed_payment: null })).toBeNull();
    expect(nextAgreedCuota(ledger, { ...fixed, payment_type: "variable" })).toBeNull();
  });
});
