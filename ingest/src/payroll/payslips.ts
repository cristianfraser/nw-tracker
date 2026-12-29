/**
 * The payroll parser's output (`cfraser/payroll-parsing-output/all.json`, written by
 * `python/parse-payroll-liquidaciones.py`) → the payslips of one
 * `employment.payslips`, and those it holds back.
 */
import fs from "node:fs";
import path from "node:path";
import {
  clPayslipSchema,
  parsedPayrollIndexSchema,
  parsedPayrollRowSchema,
  type ClPayslip,
  type ParsedPayrollFailure,
  type ParsedPayrollRowContract,
} from "nw-tracker-contracts";
import { z } from "zod";
import { parseJsonWith } from "nw-tracker-contracts/formats/json";
import { gapNotice, type KeyedNotice } from "../gapNotice.js";
import { resolveCfraserDir } from "../paths.js";
import { PENDING_LIMIT_DAYS, pendingPastLimit } from "../pendingLimit.js";

/** One payslip as the parser writes it (the shape the Python parser's output is validated against). */
export type ParsedPayrollRow = ParsedPayrollRowContract;

/** A payslip (or a source's copy of one) that is not booked, and why. */
export type HeldPayslip = { document: string; code: ParsedPayrollFailure["code"] | "copy"; reason: string };

export function payrollParseIndexPath(): string {
  return path.join(resolveCfraserDir(), "payroll-parsing-output", "all.json");
}

/** The index with its rows unread: one of a shape no longer known holds back only itself. */
const indexSchema = parsedPayrollIndexSchema.extend({ rows: z.array(z.unknown()).optional() });

const rowDocument = (row: unknown): string => {
  const said = z.looseObject({ source_pdf: z.string().min(1) }).safeParse(row);
  if (!said.success) throw new Error("the payroll parse index holds a payslip that names no document");
  return said.data.source_pdf;
};

/**
 * The parser's index as what can be booked and what is held: each payslip is judged alone by the contract, so
 * one that does not add up holds back none of the others. Throws when the index is missing or empty.
 */
export function readPayrollParseIndex(file = payrollParseIndexPath(), now = new Date()): { parser_version: string; payslips: ClPayslip[]; held: HeldPayslip[] } {
  if (!fs.existsSync(file)) throw new Error(`missing ${file} — run npm run parse:payroll-liquidaciones -w nw-tracker-ingest first`);
  const raw = parseJsonWith(indexSchema, fs.readFileSync(file, "utf8"), `payroll parse index ${file}`);
  const held: HeldPayslip[] = [...raw.failures];
  const payslips: ClPayslip[] = [];
  for (const row of raw.rows ?? []) {
    const document = rowDocument(row);
    const read = parsedPayrollRowSchema.safeParse(row);
    const payslip = read.success ? clPayslipSchema.safeParse(payslipFromParsedRow(read.data)) : read;
    if (payslip.success) payslips.push(payslip.data as ClPayslip);
    else held.push({ document, code: "unread", reason: payslip.error.issues.map((i) => i.message.replace(`${document}: `, "")).join("; ") });
  }
  const waiting = raw.waiting ?? [];
  for (const w of waiting) {
    if (pendingPastLimit(w.since, now)) held.push({ document: w.document, code: "copy", reason: `its payslip is not on file after ${PENDING_LIMIT_DAYS} days` });
  }
  if (payslips.length === 0 && held.length === 0 && waiting.length === 0) throw new Error(`no parsed payslips in ${file}`);
  return { parser_version: raw.parser_version ?? "unknown", payslips, held };
}

const NOT_BOOKED = "Each one's deposit stays an income without its deductions.";

/** One `payslip-unread` notice per kind of fault, however many payslips have it. */
export function heldPayslipNotices(held: readonly HeldPayslip[]): KeyedNotice[] {
  const of = (code: HeldPayslip["code"], item: (h: HeldPayslip) => string) => held.filter((h) => h.code === code).map((h) => item(h).slice(0, 200));
  const layouts = of("unknown_layout", (h) => h.document);
  const scans = of("no_text", (h) => h.document);
  const unread = of("unread", (h) => `${h.document}: ${h.reason}`);
  const copies = of("copy", (h) => h.document);
  return [
    ...gapNotice("layout", `${layouts.length} payslip(s) not booked: the app does not know their layout. It reads Buk's payslip and the Dirección del Trabajo's electronic finiquito. ${NOT_BOOKED} Nothing to do: the files are kept and booked once a version reads them.`, layouts),
    ...gapNotice("scan", `${scans.length} payslip(s) not booked: they are scanned images, and the app reads no image. ${NOT_BOOKED} If the employer gives the original PDF, put it in the place of the scan.`, scans),
    ...gapNotice("unread", `${unread.length} payslip(s) not booked: what was read does not agree with itself or is not understood. ${NOT_BOOKED} Compare each with its PDF:`, unread),
    ...gapNotice("copy", `${copies.length} copy(ies) of a payslip that is not on file after ${PENDING_LIMIT_DAYS} days: bring the month's payslip, or remove the copy:`, copies),
  ];
}

function payslipFromParsedRow(r: ParsedPayrollRow): ClPayslip {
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
    lines: (r.lines ?? []).map((l) => ({ position: l.position, side: l.side, section: l.section, label: l.label, amount: l.amount })),
    indices: { uf: r.uf_mes, utm: r.utm_mes, pension_cap_uf: r.tope_previsional_uf, unemployment_cap_uf: r.tope_cesantia_uf },
  };
}
