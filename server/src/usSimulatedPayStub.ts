/**
 * A US W-2 pay stub as the employer's payroll computes it (docs/history/us-income-regime-plan.md, W1): the
 * period's regular pay plus any supplemental pay, federal withholding by Pub. 15-T's percentage
 * method for the W-4 posture plus the flat supplemental rate, Social Security and Medicare on the
 * FICA wages against the year's wages so far, a pre-tax 401(k) deferral capped at the year's limit
 * with the employer's match as a memo line, and the medical, dental/vision and HSA deductions of a
 * cafeteria plan. The law is `usLegalParameters.ts`, applied in the order the payslip checks read a
 * stub (`payslipChecks.ts`): pre-tax deductions come out of regular wages first.
 *
 * Pure: values in, a stub out. One simulator for the app: the demo generator writes its stubs with
 * it (`demoData/usPayroll.ts`) and a declared US income regime projects with it, so the two can never
 * disagree.
 *
 * The year-to-date state a stub needs is what the employer's earlier stubs of the pay date's year
 * add up to (`usPayrollYtdFromStubs`, read from stubs on file by the W-2 rule's sums): FICA wages
 * (gross − cafeteria, uncapped), supplemental wages (as withheld: supplemental pay plus any regular
 * shortfall the pre-tax deductions left), and elective deferrals (pre-tax and Roth 401(k)).
 */
import { roundToCurrency } from "./displayUnits.js";
import { payslipLineKind, type PayslipLineKind, type PayslipLineSide } from "./payslipLineKinds.js";
import {
  US_PAY_PERIODS_PER_YEAR,
  usMedicareTax,
  usPercentageMethodWithholding,
  usSocialSecurityTax,
  usSupplementalWithholding,
  usTaxYear,
  type UsFilingStatus,
  type UsPayFrequency,
} from "./usLegalParameters.js";
import { usStubWageParts, type UsW2Stub } from "./usW2.js";

function cents(x: number): number {
  return roundToCurrency(x, "usd"); // convention-ok: US tax figures are dollars by law
}

/** What the employer's stubs of one calendar year paid so far (by pay date). */
export type UsPayrollYtd = { year: number; ficaWages: number; supplemental: number; deferrals: number };

export function emptyUsPayrollYtd(year: number): UsPayrollYtd {
  return { year, ficaWages: 0, supplemental: 0, deferrals: 0 };
}

/** The elections a W-2 employee makes with the employer: the W-4 and the benefit deductions per pay period. */
export type UsPayElections = {
  w4: UsFilingStatus;
  /** Pre-tax 401(k) deferral, a fraction of gross. */
  retirement401kRate: number;
  /** The employer matches dollar for dollar up to this fraction of gross (while the employee defers). */
  employerMatchRate: number;
  /** Per pay period, pre-tax through the cafeteria plan. */
  medical: number;
  dentalVision: number;
  hsa: number;
};

export type UsPayStubInput = {
  payDate: string;
  frequency: UsPayFrequency;
  /** The annual salary in effect on the pay date; the period's regular pay is its share. */
  annualSalary: number;
  /** Supplemental pay on this check (a bonus), in dollars to the cent; 0 when none. */
  supplemental: number;
  elections: UsPayElections;
  /** The year's stubs before this one; its `year` must be the pay date's. */
  ytd: UsPayrollYtd;
};

export type SimulatedUsPayStubLine = { side: PayslipLineSide; label: string; kind: PayslipLineKind; amount: number };

export type SimulatedUsPayStub = {
  payDate: string;
  regular: number;
  supplemental: number;
  federal: number;
  socialSecurity: number;
  medicare: number;
  /** Employee pre-tax 401(k) deferral. */
  k401: number;
  /** Employer match (a memo line, outside the stub's sums). */
  match: number;
  medical: number;
  dentalVision: number;
  hsa: number;
  gross: number;
  deductions: number;
  net: number;
  /** As the stub prints them, each with the kind the US classifier gives its label. */
  lines: SimulatedUsPayStubLine[];
  /** The year to date including this stub. */
  ytd: UsPayrollYtd;
};

/** The period's regular pay: the annual salary over the frequency's pay periods, to the cent. */
export function usRegularPayPerPeriod(annualSalary: number, frequency: UsPayFrequency): number {
  return cents(annualSalary / US_PAY_PERIODS_PER_YEAR[frequency]);
}

export function simulateUsPayStub(input: UsPayStubInput): SimulatedUsPayStub {
  const { payDate, frequency, elections: e } = input;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(payDate)) throw new Error(`US pay stub: pay date «${payDate}» is not YYYY-MM-DD`);
  const year = Number(payDate.slice(0, 4));
  if (input.ytd.year !== year) throw new Error(`US pay stub ${payDate}: the year to date is ${input.ytd.year}'s`);
  const ytd = input.ytd;
  const regular = usRegularPayPerPeriod(input.annualSalary, frequency);
  const supplemental = cents(input.supplemental);
  const gross = cents(regular + supplemental);
  const k401 = cents(Math.min(gross * e.retirement401kRate, Math.max(0, usTaxYear(year).elective401kLimit - ytd.deferrals)));
  const match = k401 > 0 ? cents(gross * e.employerMatchRate) : 0;
  const cafeteria = cents(e.medical + e.dentalVision + e.hsa);
  const ficaWages = cents(gross - cafeteria);
  const socialSecurity = usSocialSecurityTax(ficaWages, ytd.ficaWages, year);
  const medicare = usMedicareTax(ficaWages, ytd.ficaWages, year);
  // Pre-tax deductions come out of regular wages first (as the payslip checks read a stub).
  const regularTaxable = cents(regular - k401 - cafeteria);
  const supplementalTaxable = cents(supplemental + Math.min(0, regularTaxable));
  const federal = cents(
    usPercentageMethodWithholding(Math.max(0, regularTaxable), frequency, e.w4, year) +
      usSupplementalWithholding(supplementalTaxable, ytd.supplemental, year)
  );
  const deductions = cents(federal + socialSecurity + medicare + k401 + e.medical + e.dentalVision + e.hsa);

  const printed: { side: PayslipLineSide; label: string; amount: number }[] = [{ side: "haber", label: "Regular Pay", amount: regular }];
  if (supplemental > 0) printed.push({ side: "haber", label: "Bonus", amount: supplemental });
  printed.push(
    { side: "descuento", label: "Federal Income Tax", amount: federal },
    { side: "descuento", label: "Social Security", amount: socialSecurity },
    { side: "descuento", label: "Medicare", amount: medicare }
  );
  if (k401 > 0) printed.push({ side: "descuento", label: "401(k)", amount: k401 });
  printed.push(
    { side: "descuento", label: "Medical", amount: e.medical },
    { side: "descuento", label: "Dental", amount: e.dentalVision },
    { side: "descuento", label: "HSA", amount: e.hsa }
  );
  if (match > 0) printed.push({ side: "memo", label: "401(k) Employer Match", amount: match });

  return {
    payDate,
    regular,
    supplemental,
    federal,
    socialSecurity,
    medicare,
    k401,
    match,
    medical: e.medical,
    dentalVision: e.dentalVision,
    hsa: e.hsa,
    gross,
    deductions,
    net: cents(gross - deductions),
    lines: printed.map((l) => ({ ...l, kind: payslipLineKind(l.side, l.label, "us") })),
    ytd: {
      year,
      ficaWages: cents(ytd.ficaWages + ficaWages),
      supplemental: cents(ytd.supplemental + supplementalTaxable),
      deferrals: cents(ytd.deferrals + k401),
    },
  };
}

/**
 * The year to date a stub paid on `payDate` starts from: the given stubs of one employer whose pay
 * date is in `payDate`'s year and before it, summed by the W-2 rule's roles. The caller picks the
 * employer's stubs; a stub of another year or on/after `payDate` is left out.
 */
export function usPayrollYtdFromStubs(stubs: readonly UsW2Stub[], payDate: string): UsPayrollYtd {
  const year = Number(payDate.slice(0, 4));
  const ytd = emptyUsPayrollYtd(year);
  for (const s of stubs) {
    if (Number(s.payDate.slice(0, 4)) !== year || s.payDate >= payDate) continue;
    const p = usStubWageParts(s);
    const regularTaxable = cents(p.gross - p.supplemental - p.pretax401k - p.cafeteria);
    ytd.ficaWages = cents(ytd.ficaWages + p.gross - p.cafeteria);
    ytd.supplemental = cents(ytd.supplemental + p.supplemental + Math.min(0, regularTaxable));
    ytd.deferrals = cents(ytd.deferrals + p.pretax401k + p.roth401k);
  }
  return ytd;
}
