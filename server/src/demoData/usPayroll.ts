/**
 * A US W-2 job's pay stubs in the demo story: its pay dates (biweekly from the first), the salary
 * in effect (yearly raises), the yearly bonus, and the year-to-date state carried from stub to stub.
 * The stub itself is the app's US simulator (`usSimulatedPayStub.ts`), the one a declared US income
 * regime projects with, so every generated stub checks clean and a projection equals the stub the
 * story writes next. Pure: dates and dollars in, stubs out.
 */
import { isNyseTradingDay } from "../marketHolidays.js";
import { payslipLineKind } from "../payslipLineKinds.js";
import { emptyUsPayrollYtd, simulateUsPayStub, type UsPayrollYtd } from "../usSimulatedPayStub.js";
import { usW2sFromStubLines, type UsW2, type UsW2Stub } from "../usW2.js";
import { addDays, monthOf, monthsBetween, type UsW2Job, type Ymd } from "./person.js";

function cents(x: number): number {
  return Math.round(x * 100) / 100;
}

export type UsPayStubLine = { side: "haber" | "descuento" | "memo"; label: string; amount: number };

export type UsPayStub = {
  job: UsW2Job;
  payDate: Ymd;
  periodStart: Ymd;
  periodEnd: Ymd;
  regular: number;
  bonus: number;
  federal: number;
  socialSecurity: number;
  medicare: number;
  /** Employee pre-tax deferral. */
  k401: number;
  /** Employer match (a memo line: outside the stub's sums). */
  match: number;
  medical: number;
  dentalVision: number;
  hsa: number;
  gross: number;
  deductions: number;
  net: number;
  lines: UsPayStubLine[];
};

/** A scheduled pay date and the day it was paid (the business day before when the market is closed). */
export type UsPayDate = { nominal: Ymd; paid: Ymd };

/**
 * Pay dates from the job's first through `through` (inclusive): every 14 days; a date the market
 * is closed (a bank holiday on a Friday, July 4) is paid the business day before.
 */
export function usPayDates(job: UsW2Job, through: Ymd): UsPayDate[] {
  const out: UsPayDate[] = [];
  const end = job.to == null ? through : `${job.to}-31` < through ? `${job.to}-31` : through;
  for (let d = job.firstPayDate; d <= end; d = addDays(d, 14)) {
    let paid = d;
    while (!isNyseTradingDay(paid)) paid = addDays(paid, -1);
    out.push({ nominal: d, paid });
  }
  return out;
}

/**
 * The annual salary in effect on `payDate`: a raise every `raiseMonth` once a year has passed — the
 * fraction, plus the dollars that review's year adds (`raiseExtraUsd`), which later raises compound on.
 */
export function usAnnualSalary(job: UsW2Job, payDate: Ymd): number {
  const month = monthOf(payDate);
  const mm = String(job.raiseMonth).padStart(2, "0");
  let salary = job.annualSalaryUsd;
  for (let y = Number(job.from.slice(0, 4)); `${y}-${mm}` <= month; y++) {
    if (monthsBetween(job.from, `${y}-${mm}`) >= 12) salary = salary * (1 + job.yearlyRaise) + (job.raiseExtraUsd?.[y] ?? 0);
  }
  return Math.round(salary);
}

export type { UsPayrollYtd };

/** A fresh year-to-date state: the first stub of each year resets it (`usPayStub`). */
export function newUsPayrollYtd(): UsPayrollYtd {
  return emptyUsPayrollYtd(0);
}

/**
 * One stub, by the app's US simulator (`usSimulatedPayStub.ts`). The bonus rides on the first check
 * of its month (scheduled on or before the 14th), from the job's second year; `ytd` is updated in
 * place (reset at each new pay year).
 */
export function usPayStub(job: UsW2Job, date: UsPayDate, ytd: UsPayrollYtd): UsPayStub {
  const payDate = date.paid;
  const year = Number(payDate.slice(0, 4));
  if (ytd.year !== year) Object.assign(ytd, emptyUsPayrollYtd(year));
  const salary = usAnnualSalary(job, payDate);
  const bonusDue =
    job.bonus != null &&
    Number(payDate.slice(5, 7)) === job.bonus.month &&
    Number(date.nominal.slice(8, 10)) <= 14 &&
    monthsBetween(job.from, monthOf(payDate)) >= 11;
  const bonus = bonusDue ? cents(salary * (job.bonus!.fractionByYear?.[year] ?? job.bonus!.fraction)) : 0;
  const s = simulateUsPayStub({
    payDate,
    frequency: job.payFrequency,
    annualSalary: salary,
    supplemental: bonus,
    elections: {
      w4: job.w4FilingStatus,
      retirement401kRate: job.retirement401kRate,
      employerMatchRate: job.employerMatchRate,
      medical: job.medicalUsd,
      dentalVision: job.dentalVisionUsd,
      hsa: job.hsaUsd,
    },
    ytd,
  });
  Object.assign(ytd, s.ytd);
  // The two weeks worked: Monday to the Sunday five days before the scheduled pay date.
  const periodEnd = addDays(date.nominal, -5);
  return {
    job,
    payDate,
    periodStart: addDays(periodEnd, -13),
    periodEnd,
    regular: s.regular,
    bonus: s.supplemental,
    federal: s.federal,
    socialSecurity: s.socialSecurity,
    medicare: s.medicare,
    k401: s.k401,
    match: s.match,
    medical: s.medical,
    dentalVision: s.dentalVision,
    hsa: s.hsa,
    gross: s.gross,
    deductions: s.deductions,
    net: s.net,
    lines: s.lines.map((l) => ({ side: l.side, label: l.label, amount: l.amount })),
  };
}

/**
 * A stub as the W-2 rule reads it (`usW2.ts` `usW2sFromStubLines`, the app's one W-2 rule): each line
 * with the kind the US classifier gives its label, as the import stores it.
 */
export function usW2StubOf(s: UsPayStub): UsW2Stub {
  return {
    ref: `${s.job.id}/${s.payDate}`,
    payDate: s.payDate,
    employer: s.job.employer,
    ein: s.job.ein,
    lines: s.lines.map((l) => ({ side: l.side, kind: payslipLineKind(l.side, l.label, "us"), amount: l.amount })),
  };
}

/** The year's W-2s of the stubs, by the app's rule. */
export function usW2sOfStubs(stubs: readonly UsPayStub[]): UsW2[] {
  return usW2sFromStubLines(stubs.map(usW2StubOf));
}
