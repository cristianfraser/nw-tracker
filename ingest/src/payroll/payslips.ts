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
export type HeldPayslip = { document: string; code: ParsedPayrollFailure["code"] | "copy" | "review"; reason: string };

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

/** Where payslips are handed in and corrected (client `PayslipIntake.tsx`). */
const PAYSLIPS_PAGE = "/flows/income#payslips";
/** The document waits, which says nothing of its payslip: one booked before stays when its PDF stops reading. */
const MEANWHILE = "Until then, one that was booked before stays as it was, and the deposit of a new one is an income without its deductions.";

/** One `payslip-unread` notice per kind of fault, however many payslips have it. */
export function heldPayslipNotices(held: readonly HeldPayslip[]): KeyedNotice[] {
  const of = (code: HeldPayslip["code"], item: (h: HeldPayslip) => string) => held.filter((h) => h.code === code).map((h) => item(h).slice(0, 200));
  const review = held.filter((h) => h.code === "review" || h.code === "unknown_layout" || h.code === "no_text").map((h) => `${h.document}: ${h.reason}`.slice(0, 200));
  const unread = of("unread", (h) => `${h.document}: ${h.reason}`);
  const copies = of("copy", (h) => h.document);
  return [
    ...gapNotice("review", `${review.length} payslip document(s) wait for you. Open them on the income page (${PAYSLIPS_PAGE}): the form has what was read and says what does not hold; correct it, or type what is missing, and book it. ${MEANWHILE}`, review),
    ...gapNotice("unread", `${unread.length} payslip document(s) not taken: what was read does not agree with itself or is not understood. ${MEANWHILE} Compare each with its PDF:`, unread),
    ...gapNotice("copy", `${copies.length} copy(ies) of a payslip that is not on file after ${PENDING_LIMIT_DAYS} days: bring the month's payslip, or remove the copy:`, copies),
  ];
}

/** A payslip as its stored reading states it: {@link payslipFromParsedRow} the other way. */
export function parsedRowOf(p: ClPayslip): ParsedPayrollRow {
  const { earnings: e, deductions: d } = p;
  return {
    source_pdf: p.document,
    format: "form",
    period_month: p.period_month,
    employer_name: p.employer.name,
    employer_rut: p.employer.rut,
    pay_period_label: p.pay_period_label,
    earning_type: p.kind,
    pension_fund: p.pension_fund ?? null,
    health_provider: p.health_provider ?? null,
    entry: p.entry,
    computed_totals: p.computed_totals,
    base_salary_clp: e.base_salary,
    colacion_clp: e.meal_allowance,
    movilizacion_clp: e.transport_allowance,
    gratificacion_clp: e.bonus,
    total_imponible_clp: e.taxable_total,
    total_no_imponible_clp: e.non_taxable_total,
    total_haberes_clp: e.total,
    desc_afp_clp: d.pension,
    desc_health_clp: d.health,
    desc_tax_clp: d.income_tax,
    desc_cesantia_clp: d.unemployment_insurance,
    desc_apv_clp: d.voluntary_pension,
    desc_other_clp: d.other,
    total_descuentos_clp: d.total,
    liquido_clp: p.net_pay,
    uf_mes: p.indices.uf,
    utm_mes: p.indices.utm,
    tope_previsional_uf: p.indices.pension_cap_uf,
    tope_cesantia_uf: p.indices.unemployment_cap_uf,
    lines: p.lines,
  };
}

export function payslipFromParsedRow(r: ParsedPayrollRow): ClPayslip {
  return {
    jurisdiction: "cl",
    pay_period: "monthly",
    document: r.source_pdf,
    period_month: r.period_month,
    employer: { name: r.employer_name, rut: r.employer_rut },
    pay_period_label: r.pay_period_label,
    kind: r.earning_type ?? "salary",
    pension_fund: r.pension_fund ?? null,
    health_provider: r.health_provider,
    entry: r.entry,
    computed_totals: r.computed_totals,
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
    lines: (r.lines ?? []).map((l) => ({ position: l.position, side: l.side, section: l.section, label: l.label, amount: l.amount, kind: l.kind })),
    indices: { uf: r.uf_mes, utm: r.utm_mes, pension_cap_uf: r.tope_previsional_uf, unemployment_cap_uf: r.tope_cesantia_uf },
  };
}
