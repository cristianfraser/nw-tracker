/**
 * The payroll parser's output (`cfraser/payroll-parsing-output/all.json`, written by
 * `python/parse-payroll-liquidaciones.py`) → one `employment.payslips` payload.
 */
import fs from "node:fs";
import path from "node:path";
import { parsedPayrollIndexSchema, type ClPayslip, type EmploymentPayslipsPayload, type ParsedPayrollRowContract } from "nw-tracker-contracts";
import { parseJsonWith } from "nw-tracker-contracts/formats/json";
import { resolveCfraserDir } from "../paths.js";
import { PENDING_LIMIT_DAYS, pendingPastLimit } from "../pendingLimit.js";

/** One payslip as the parser writes it (the shape the Python parser's output is validated against). */
export type ParsedPayrollRow = ParsedPayrollRowContract;

export type PayrollParseIndex = { parser_version?: string; rows?: ParsedPayrollRow[]; failures?: unknown[] | number; waiting?: { document: string; since: string }[] };

export function payrollParseIndexPath(): string {
  return path.join(resolveCfraserDir(), "payroll-parsing-output", "all.json");
}

/** Reads the parser's index; throws when it is missing, recorded failures, holds no payslip, or a copy has waited for its payslip past the limit. None (null) while only copies whose payslip has not arrived are there. */
export function readPayrollParseIndex(file = payrollParseIndexPath(), now = new Date()): { parser_version: string; rows: ParsedPayrollRow[] } | null {
  if (!fs.existsSync(file)) throw new Error(`missing ${file} — run npm run parse:payroll-liquidaciones -w nw-tracker-ingest first`);
  const raw: PayrollParseIndex = parseJsonWith(parsedPayrollIndexSchema, fs.readFileSync(file, "utf8"), `payroll parse index ${file}`);
  const failures = Array.isArray(raw.failures) ? raw.failures.length : (raw.failures ?? 0);
  if (failures > 0) throw new Error(`${file} records ${failures} failure(s) — fix them and re-run parse:payroll-liquidaciones`);
  const overdue = (raw.waiting ?? []).filter((w) => pendingPastLimit(w.since, now));
  if (overdue.length > 0) {
    throw new Error(
      `${overdue.map((w) => w.document).join(", ")}: a copy whose payslip is not on file after ${PENDING_LIMIT_DAYS} days — bring the month's payslip, or remove the copy`
    );
  }
  if (!raw.rows?.length && raw.waiting?.length) return null;
  if (!raw.rows?.length) throw new Error(`no parsed payslips in ${file}`);
  return { parser_version: raw.parser_version ?? "unknown", rows: raw.rows };
}

export function payslipFromParsedRow(r: ParsedPayrollRow): ClPayslip {
  if (!r.lines?.length) throw new Error(`${r.source_pdf}: no lines in the parse — re-run parse:payroll-liquidaciones`);
  return {
    jurisdiction: "cl",
    pay_period: "monthly",
    document: r.source_pdf,
    period_month: r.period_month,
    employer: { name: r.employer_name, rut: r.employer_rut },
    pay_period_label: r.pay_period_label,
    kind: r.earning_type ?? "salary",
    pension_fund: r.pension_fund ?? null,
    earnings: {
      base_salary: r.base_salary_clp,
      meal_allowance: r.colacion_clp,
      transport_allowance: r.movilizacion_clp,
      bonus: r.gratificacion_clp,
      taxable_total: r.total_imponible_clp,
      non_taxable_total: r.total_no_imponible_clp,
      total: r.total_haberes_clp,
    },
    deductions: {
      pension: r.desc_afp_clp,
      health: r.desc_health_clp,
      income_tax: r.desc_tax_clp,
      unemployment_insurance: r.desc_cesantia_clp,
      voluntary_pension: r.desc_apv_clp,
      other: r.desc_other_clp,
      total: r.total_descuentos_clp,
    },
    net_pay: r.liquido_clp,
    lines: r.lines.map((l) => ({ position: l.position, side: l.side, section: l.section, label: l.label, amount: l.amount })),
    indices: { uf: r.uf_mes, utm: r.utm_mes, pension_cap_uf: r.tope_previsional_uf, unemployment_cap_uf: r.tope_cesantia_uf },
  };
}

export function payslipsPayload(index: { parser_version: string; rows: ParsedPayrollRow[] }): EmploymentPayslipsPayload {
  return { parser_version: index.parser_version, payslips: index.rows.map(payslipFromParsedRow) };
}
