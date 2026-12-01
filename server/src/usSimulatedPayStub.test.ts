/**
 * The app's US pay-stub simulator: a year of stubs carries its year to date, and the year to date
 * read back from the stubs (by the W-2 rule's sums) is the one carried, so a projection started from
 * the stubs on file continues the year exactly; the Social Security base and the 401(k) limit stop
 * their lines mid-year.
 */
import { describe, expect, it } from "vitest";
import { usTaxYear } from "./usLegalParameters.js";
import {
  emptyUsPayrollYtd,
  simulateUsPayStub,
  usPayrollYtdFromStubs,
  usRegularPayPerPeriod,
  type SimulatedUsPayStub,
  type UsPayElections,
  type UsPayrollYtd,
} from "./usSimulatedPayStub.js";
import type { UsW2Stub } from "./usW2.js";

const ELECTIONS: UsPayElections = { w4: "single", retirement401kRate: 0.1, employerMatchRate: 0.04, medical: 120, dentalVision: 15, hsa: 50 };

/** Every other Friday of 2025 from Jan 10; a bonus on the first March check. */
function payDates2025(): string[] {
  const out: string[] = [];
  for (let d = new Date(Date.UTC(2025, 0, 10)); d.getUTCFullYear() === 2025; d = new Date(d.getTime() + 14 * 86_400_000)) {
    out.push(d.toISOString().slice(0, 10));
  }
  return out;
}

function asW2Stub(s: SimulatedUsPayStub): UsW2Stub {
  return { ref: s.payDate, payDate: s.payDate, employer: "Example Labs Inc.", ein: "89-0000001", lines: s.lines };
}

/** A year at a salary above the Social Security base, with a March bonus. */
function simulateYear(annualSalary: number): { stubs: SimulatedUsPayStub[]; before: UsPayrollYtd[] } {
  let ytd = emptyUsPayrollYtd(2025);
  const stubs: SimulatedUsPayStub[] = [];
  const before: UsPayrollYtd[] = [];
  let bonusPaid = false;
  for (const payDate of payDates2025()) {
    const bonus = !bonusPaid && payDate.slice(5, 7) === "03" ? 30_000 : 0;
    if (bonus > 0) bonusPaid = true;
    before.push(ytd);
    const s = simulateUsPayStub({ payDate, frequency: "biweekly", annualSalary, supplemental: bonus, elections: ELECTIONS, ytd });
    stubs.push(s);
    ytd = s.ytd;
  }
  return { stubs, before };
}

describe("the US pay-stub simulator", () => {
  it("reads back from the stubs the year to date it carried, stub by stub", () => {
    const { stubs, before } = simulateYear(260_000);
    const onFile = stubs.map(asW2Stub);
    for (const [i, s] of stubs.entries()) expect(usPayrollYtdFromStubs(onFile, s.payDate)).toEqual(before[i]);
    // A stub of another year is no part of this one.
    const nextYear = { ...onFile[0]!, payDate: "2026-01-09", ref: "next" };
    expect(usPayrollYtdFromStubs([...onFile, nextYear], "2025-12-31")).toEqual(stubs.at(-1)!.ytd);
  });

  it("stops Social Security at the year's wage base and the 401(k) at the elective limit", () => {
    const { stubs } = simulateYear(260_000);
    const law = usTaxYear(2025);
    expect(stubs.at(-1)!.socialSecurity).toBe(0);
    expect(stubs.at(-1)!.k401).toBe(0);
    expect(Math.round(stubs.reduce((a, s) => a + s.k401 * 100, 0)) / 100).toBe(law.elective401kLimit);
    // No match once nothing is deferred.
    expect(stubs.at(-1)!.match).toBe(0);
    expect(stubs.at(-1)!.ytd.ficaWages).toBeGreaterThan(law.socialSecurityWageBase);
  });

  it("prints its lines with their US kinds, the bonus only on the check that pays it", () => {
    const { stubs } = simulateYear(130_000);
    const withBonus = stubs.find((s) => s.supplemental > 0)!;
    expect(withBonus.lines.map((l) => l.kind)).toEqual([
      "wages",
      "supplemental_bonus",
      "federal_income_tax",
      "social_security_tax",
      "medicare_tax",
      "retirement_401k_pretax",
      "health_premium",
      "dental_vision",
      "hsa",
      "employer_401k_match",
    ]);
    expect(stubs[0]!.lines.some((l) => l.kind === "supplemental_bonus")).toBe(false);
    expect(stubs[0]!.regular).toBe(usRegularPayPerPeriod(130_000, "biweekly"));
    expect(stubs[0]!.net).toBe(Math.round((stubs[0]!.gross - stubs[0]!.deductions) * 100) / 100);
  });

  it("refuses a year to date of another year", () => {
    expect(() =>
      simulateUsPayStub({ payDate: "2025-01-10", frequency: "biweekly", annualSalary: 100_000, supplemental: 0, elections: ELECTIONS, ytd: emptyUsPayrollYtd(2024) })
    ).toThrow(/year to date is 2024's/);
  });
});
