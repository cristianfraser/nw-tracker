/**
 * A US W-2 regime's pays of a month (docs/history/us-income-regime-plan.md, W3): its biweekly pay dates whose
 * deposit lands in the month (`usBiweeklyPayDates`: every 14 days from the anchor, scheduled no later
 * than the regime's end, paid the US bank business day on or before), each either on file — a US stub
 * of the employer's EIN paid within {@link US_STUB_ON_FILE_DAYS} of it — or simulated by the app's US
 * simulator (`usSimulatedPayStub.ts`) at the regime's annual salary and elections, from the year to
 * date its earlier stubs leave: the ones on file plus the ones simulated before it in the month. No
 * bonus is projected, and a last partial period is not prorated (a pay date after the regime's end
 * is not projected).
 */
import { sumInCurrency } from "./displayUnits.js";
import { monthEndUtcYmd } from "nw-tracker-contracts";
import type { UsIncomeRegimeDraftDto } from "nw-tracker-contracts/dto";
import { RegimeSimulationError } from "./simulatedPayslip.js";
import { usBiweeklyPayDates, type UsPayDate } from "./usBankCalendar.js";
import { US_TAX_YEARS } from "./usLegalParameters.js";
import { usPayStubsOfEmployer } from "./usPayStubsOnFile.js";
import { simulateUsPayStub, usPayrollYtdFromStubs, type SimulatedUsPayStub } from "./usSimulatedPayStub.js";
import type { UsW2Stub } from "./usW2.js";

/** A stub on file paid this many days from a pay date is that pay date's (a stub dated by its period, a payroll a day early). */
export const US_STUB_ON_FILE_DAYS = 3;

const DAY_MS = 86_400_000;

/** The terms of a US regime its pays read (a stored regime or a draft). */
export type UsRegimeTerms = Pick<UsIncomeRegimeDraftDto, "employer_name" | "employer_rut" | "base_salary" | "pay_anchor_date" | "ends_on" | "us_elections">;

/** One pay of the month: on file (nothing projected), or the stub the regime would pay. */
export type UsRegimePay = { date: UsPayDate; on_file: true; stub: null } | { date: UsPayDate; on_file: false; stub: SimulatedUsPayStub };

/** What a simulated stub's deductions are: gastos (taxes, health premiums) or savings (401(k), HSA), as `payslipExpenseLines.ts` reads a real stub. */
export function usStubDeductionParts(s: SimulatedUsPayStub): { expenses: number; savings: number } {
  // convention-ok: a simulated US stub is dollars
  return {
    expenses: sumInCurrency([s.federal, s.socialSecurity, s.medicare, s.medical, s.dentalVision], "usd"),
    savings: sumInCurrency([s.k401, s.hsa], "usd"),
  };
}

/**
 * The regime's pays landing in `periodMonth`, oldest first; empty when none does. Throws
 * `RegimeSimulationError` `no_us_tax_year` when a pay to simulate falls in a year the US law table
 * does not list.
 */
export function usRegimePaysOfMonth(regime: UsRegimeTerms, periodMonth: string): UsRegimePay[] {
  const dates = usBiweeklyPayDates(regime.pay_anchor_date, `${periodMonth}-01`, monthEndUtcYmd(periodMonth), regime.ends_on);
  if (dates.length === 0) return [];
  const year = Number(periodMonth.slice(0, 4));
  const onFile = usPayStubsOfEmployer(regime.employer_rut, year);
  // A pay near New Year may have its stub dated in the other year: it still is that pay.
  const month = Number(periodMonth.slice(5, 7));
  const nearYearEdge = [
    ...(month === 1 ? usPayStubsOfEmployer(regime.employer_rut, year - 1) : []),
    ...(month === 12 ? usPayStubsOfEmployer(regime.employer_rut, year + 1) : []),
  ];
  const simulated: UsW2Stub[] = [];
  return dates.map((date): UsRegimePay => {
    const paidMs = Date.parse(date.paid);
    if ([...onFile, ...nearYearEdge].some((s) => Math.abs(Date.parse(s.payDate) - paidMs) <= US_STUB_ON_FILE_DAYS * DAY_MS)) {
      return { date, on_file: true, stub: null };
    }
    if (!US_TAX_YEARS[year]) throw new RegimeSimulationError("no_us_tax_year", `income regime: the US law table lists no ${year} (pay date ${date.paid})`);
    const e = regime.us_elections;
    const stub = simulateUsPayStub({
      payDate: date.paid,
      frequency: "biweekly",
      annualSalary: regime.base_salary,
      supplemental: 0,
      elections: {
        w4: e.w4_filing_status,
        retirement401kRate: e.retirement_401k_rate,
        employerMatchRate: e.employer_match_rate,
        medical: e.medical,
        dentalVision: e.dental_vision,
        hsa: e.hsa,
      },
      ytd: usPayrollYtdFromStubs([...onFile, ...simulated], date.paid),
    });
    simulated.push({ ref: `projected/${date.paid}`, payDate: date.paid, employer: regime.employer_name, ein: regime.employer_rut, lines: stub.lines });
    return { date, on_file: false, stub };
  });
}
