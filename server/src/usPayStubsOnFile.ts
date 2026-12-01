/**
 * The US W-2 pay stubs on file (`payroll_work_earnings` with `jurisdiction = 'us'`, migration 298)
 * as the W-2 rule reads them (`usW2.ts`): one tax year's stubs in pay-date order, each with its
 * lines' kinds, and the W-4 filing statuses they were withheld under. Read by the Form 1040 draft
 * and by the year-to-date state a simulated stub starts from (`usSimulatedPayStub.ts`).
 */
import { db } from "./db.js";
import type { PayslipLineKind, PayslipLineSide } from "./payslipLineKinds.js";
import type { UsFilingStatus } from "./usLegalParameters.js";
import type { UsW2Stub } from "./usW2.js";
import { usPayrollYtdFromStubs, type UsPayrollYtd } from "./usSimulatedPayStub.js";

/** An EIN as digits only («89-0000001» and «890000001» are one employer). */
function einDigits(ein: string): string {
  return ein.replace(/\D/g, "");
}

/**
 * The year to date a stub of the employer with `ein` paid on `payDate` starts from: that
 * employer's stubs on file earlier in the pay date's year (`usPayrollYtdFromStubs`).
 */
export function usPayrollYtdOnFile(ein: string, payDate: string): UsPayrollYtd {
  return usPayrollYtdFromStubs(usPayStubsOfEmployer(ein, Number(payDate.slice(0, 4))), payDate);
}

/** The employer's US stubs on file in `year` (its EIN compared by digits), oldest pay date first. */
export function usPayStubsOfEmployer(ein: string, year: number): UsW2Stub[] {
  const digits = einDigits(ein);
  if (!digits) throw new Error(`US pay stubs: «${ein}» is not an EIN`);
  return loadUsPayStubsOfYear(year).stubs.filter((s) => einDigits(s.ein) === digits);
}

type StubRow = {
  id: number;
  source_pdf: string;
  pay_date: string | null;
  employer_name: string;
  employer_rut: string | null;
  w4_filing_status: UsFilingStatus | null;
};

/** One tax year's US stubs, oldest pay date first; throws on a stub without its EIN, W-4 status or lines. */
export function loadUsPayStubsOfYear(taxYear: number): { stubs: UsW2Stub[]; statuses: Set<UsFilingStatus>; firstPayDate: string | null } {
  const heads = db
    .prepare(
      `SELECT id, source_pdf, pay_date, employer_name, employer_rut, w4_filing_status FROM payroll_work_earnings
        WHERE jurisdiction = 'us' AND pay_date LIKE ? ORDER BY pay_date, id`
    )
    .all(`${taxYear}-%`) as StubRow[];
  const lineRows = db
    .prepare(
      `SELECT l.payslip_id, l.side, l.kind, l.amount FROM payslip_lines l
         JOIN payroll_work_earnings p ON p.id = l.payslip_id
        WHERE p.jurisdiction = 'us' AND p.pay_date LIKE ? ORDER BY l.payslip_id, l.position`
    )
    .all(`${taxYear}-%`) as { payslip_id: number; side: PayslipLineSide; kind: PayslipLineKind | null; amount: number }[];
  const linesById = new Map<number, UsW2Stub["lines"][number][]>();
  for (const l of lineRows) {
    if (l.kind == null) throw new Error(`US pay stubs: payslip ${l.payslip_id} has a line without a kind`);
    const list = linesById.get(l.payslip_id) ?? [];
    list.push({ side: l.side, kind: l.kind, amount: l.amount });
    linesById.set(l.payslip_id, list);
  }
  const statuses = new Set<UsFilingStatus>();
  const stubs = heads.map((h): UsW2Stub => {
    if (h.employer_rut == null) throw new Error(`US pay stubs: payslip ${h.source_pdf} has no employer EIN`);
    if (h.w4_filing_status == null) throw new Error(`US pay stubs: payslip ${h.source_pdf} has no W-4 filing status`);
    statuses.add(h.w4_filing_status);
    const lines = linesById.get(h.id);
    if (!lines) throw new Error(`US pay stubs: payslip ${h.source_pdf} has no lines`);
    return { ref: h.source_pdf, payDate: h.pay_date!, employer: h.employer_name, ein: h.employer_rut, lines };
  });
  return { stubs, statuses, firstPayDate: heads[0]?.pay_date ?? null };
}

