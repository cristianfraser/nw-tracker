/**
 * The year to date a US stub starts from, read from the employer's stubs on file: stubs written
 * through `employment.payslips` give back the state the simulator carried; another employer's
 * stubs and a later or other-year stub are no part of it.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { employmentPayslipsKind, type UsPayslip } from "nw-tracker-contracts";
import { db } from "./db.js";
import { applyEmploymentPayslips } from "./payslipsApply.js";
import { overrideFxDaily } from "./test/fxDailyFixture.js";
import { usPayStubsOfEmployer } from "./usPayStubsOnFile.js";
import { emptyUsPayrollYtd, simulateUsPayStub, usPayrollYtdFromStubs, type SimulatedUsPayStub, type UsPayElections } from "./usSimulatedPayStub.js";

const PREFIX = "vitest-us-ytd/";
const ELECTIONS: UsPayElections = { w4: "single", retirement401kRate: 0.06, employerMatchRate: 0.04, medical: 120, dentalVision: 15, hsa: 50 };
const DATES = ["2025-01-10", "2025-01-24", "2025-02-07"];

function asPayslip(s: SimulatedUsPayStub, employer: { name: string; ein: string }): UsPayslip {
  return {
    jurisdiction: "us",
    pay_period: "biweekly",
    document: `${PREFIX}${employer.ein}/${s.payDate}.pdf`,
    period_month: s.payDate.slice(0, 7),
    pay_date: s.payDate,
    period_start: s.payDate,
    period_end: s.payDate,
    employer,
    kind: "salary",
    w4: { filing_status: "single" },
    gross_pay: s.gross,
    total_deductions: s.deductions,
    net_pay: s.net,
    lines: s.lines.map((l, position) => ({ position, side: l.side, label: l.label, amount: l.amount })),
  };
}

function simulate(annualSalary: number, dates: readonly string[]): SimulatedUsPayStub[] {
  let ytd = emptyUsPayrollYtd(2025);
  return dates.map((payDate) => {
    const s = simulateUsPayStub({ payDate, frequency: "biweekly", annualSalary, supplemental: payDate === "2025-01-24" ? 5_000 : 0, elections: ELECTIONS, ytd });
    ytd = s.ytd;
    return s;
  });
}

/** The year to date a stub of the employer with `ein` paid on `payDate` starts from. */
function usPayrollYtdOnFile(ein: string, payDate: string) {
  return usPayrollYtdFromStubs(usPayStubsOfEmployer(ein, Number(payDate.slice(0, 4))), payDate);
}

describe("the US year to date on file", () => {
  let restoreFx: () => void = () => {};
  beforeEach(() => {
    restoreFx = overrideFxDaily(DATES.map((d) => [d, 950] as [string, number]));
  });
  afterEach(() => {
    db.prepare(`DELETE FROM payroll_work_earnings WHERE source_pdf LIKE '${PREFIX}%'`).run();
    restoreFx();
  });

  it("is what the employer's earlier stubs of the year carried", () => {
    const mine = simulate(150_000, DATES);
    const other = simulate(90_000, DATES.slice(0, 2));
    const payslips = [
      ...mine.map((s) => asPayslip(s, { name: "EXAMPLE LABS INC", ein: "89-0000001" })),
      ...other.map((s) => asPayslip(s, { name: "OTHER CO", ein: "89-0000002" })),
    ];
    applyEmploymentPayslips(employmentPayslipsKind.payload.parse({ parser_version: "vitest", payslips }));

    // The EIN is compared by its digits.
    expect(usPayrollYtdOnFile("890000001", "2025-02-21")).toEqual(mine[2]!.ytd);
    // A stub on or after the pay date is not before it.
    expect(usPayrollYtdOnFile("89-0000001", "2025-01-24")).toEqual(mine[0]!.ytd);
    expect(usPayrollYtdOnFile("89-0000002", "2025-02-21")).toEqual(other[1]!.ytd);
    // Another year starts empty.
    expect(usPayrollYtdOnFile("89-0000001", "2026-01-09")).toEqual(emptyUsPayrollYtd(2026));
  });
});
