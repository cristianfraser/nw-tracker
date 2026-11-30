/**
 * Where a payslip's copies live. The employer's liquidación of a month reaches us twice — mailed by
 * Buk on payday (`fetch:buk-payslip-mails`) and listed on its portal (`fetch:buk-payslips`) — as
 * two different PDF files (the portal renders with wkhtmltopdf, the mail with another generator),
 * so they can only be compared by what they print.
 *
 * Each source keeps its own copy under `cfraser/liquidaciones/<YYYY>/sources/<YYYY-MM>.<source>.pdf`
 * (the portal's web view beside it as `.portal.html`); the first copy to arrive is also the
 * month's payslip, `<YYYY>/<YYYY-MM>.pdf`, which the parser reads. The parser skips `sources/` and
 * holds every copy there to the payslip's reading (`parse-payroll-liquidaciones.py`), so a mailed
 * and a portal copy that print different figures fail the parse.
 */
import fs from "node:fs";
import path from "node:path";
import { ensureDir, resolveCfraserDir } from "../paths.js";

export type PayslipCopySource = "mail" | "portal";

/** The folder under each year holding the copies (the parser's scan skips it). */
export const PAYSLIP_COPIES_DIRNAME = "sources";

function assertPeriod(period: string): void {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) throw new Error(`payslip period must be YYYY-MM, got «${period}»`);
}

export function liquidacionesDir(): string {
  return path.join(resolveCfraserDir(), "liquidaciones");
}

/** The month's payslip, the file the parser reads. */
export function payslipFile(period: string): string {
  assertPeriod(period);
  return path.join(liquidacionesDir(), period.slice(0, 4), `${period}.pdf`);
}

/** One source's copy of the month's payslip. */
export function payslipCopyFile(period: string, source: PayslipCopySource, ext: "pdf" | "html" = "pdf"): string {
  assertPeriod(period);
  return path.join(liquidacionesDir(), period.slice(0, 4), PAYSLIP_COPIES_DIRNAME, `${period}.${source}.${ext}`);
}

export function hasPayslipCopy(period: string, source: PayslipCopySource): boolean {
  return fs.existsSync(payslipCopyFile(period, source));
}

/**
 * Keep a source's copy (already a plain, readable PDF at `stagedPdf`, moved into place) and make
 * it the month's payslip when none is on file. Returns whether it became the payslip.
 */
export function keepPayslipCopy(period: string, source: PayslipCopySource, stagedPdf: string): { becamePayslip: boolean } {
  const copy = payslipCopyFile(period, source);
  ensureDir(path.dirname(copy));
  fs.renameSync(stagedPdf, copy);
  const main = payslipFile(period);
  if (fs.existsSync(main)) return { becamePayslip: false };
  fs.copyFileSync(copy, main);
  return { becamePayslip: true };
}
