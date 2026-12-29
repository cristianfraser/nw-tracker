import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { employmentPayslipsKind, INGEST_RUN_STEP_LINE_MAX } from "nw-tracker-contracts";
import { heldPayslipNotices, readPayrollParseIndex, type ParsedPayrollRow } from "./payslips.js";

const ROW: ParsedPayrollRow = {
  source_pdf: "liquidaciones/2099/2099-01.pdf",
  period_month: "2099-01",
  employer_name: "VITEST EMPLEADOR SPA",
  employer_rut: null,
  pay_period_label: null,
  base_salary_clp: 1000,
  colacion_clp: 10,
  movilizacion_clp: 20,
  gratificacion_clp: null,
  total_imponible_clp: 1000,
  total_no_imponible_clp: 30,
  total_haberes_clp: 1030,
  desc_afp_clp: 110,
  desc_health_clp: 70,
  desc_tax_clp: 0,
  desc_cesantia_clp: 6,
  desc_apv_clp: 0,
  desc_other_clp: null,
  total_descuentos_clp: 186,
  liquido_clp: 844,
  uf_mes: 40000.5,
  utm_mes: null,
  tope_previsional_uf: 87.8,
  tope_cesantia_uf: null,
  format: "talana_buk",
  lines: [
    { position: 0, side: "haber", section: "imponible", label: "Sueldo Ganado", amount: 1000 },
    { position: 1, side: "haber", section: "no_imponible", label: "Asig. Colación", amount: 10 },
    { position: 2, side: "haber", section: "no_imponible", label: "Asig. Movilización", amount: 20 },
    { position: 3, side: "descuento", section: null, label: "Descuento AFP", amount: 110 },
    { position: 4, side: "descuento", section: null, label: "Cotizacion Salud", amount: 70 },
    { position: 5, side: "descuento", section: null, label: "Seguro de Desempleo", amount: 6 },
  ],
};

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function index(body: unknown): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "vitest-payroll-"));
  dirs.push(d);
  const file = path.join(d, "all.json");
  fs.writeFileSync(file, JSON.stringify(body));
  return file;
}

/** A copy filed before its payslip. */
const WAITS = { document: "2030-02.mail.pdf", since: "2030-03-01T00:00:00.000Z" };

describe("payroll parse index → employment.payslips", () => {
  const OTHER = "liquidaciones/2099/2099-02.pdf";

  it("maps each parsed payslip onto the contract", () => {
    const { payslips, held, parser_version } = readPayrollParseIndex(index({ parser_version: "abc", rows: [ROW], failures: [], waiting: [WAITS] }), new Date("2030-03-20T00:00:00Z"));
    expect(held).toEqual([]);
    const payload = employmentPayslipsKind.payload.parse({ parser_version, payslips });
    expect(payload).toMatchObject({ parser_version: "abc" });
    expect(payload.payslips[0]).toMatchObject({
      document: "liquidaciones/2099/2099-01.pdf",
      kind: "salary",
      earnings: { meal_allowance: 10, transport_allowance: 20, bonus: null, non_taxable_total: 30 },
      deductions: { pension: 110, unemployment_insurance: 6, total: 186 },
      net_pay: 844,
      indices: { uf: 40000.5, utm: null, pension_cap_uf: 87.8 },
    });
    expect(payload.payslips[0]!.lines).toHaveLength(6);
  });

  it.each([
    { why: "whose lines do not add up to a total", bad: { lines: ROW.lines!.slice(0, -1) }, reason: /descuentos lines add up to 180, total 186/ },
    { why: "whose lines do not give the net pay", bad: { lines: ROW.lines!.slice(0, -1), total_descuentos_clp: null }, reason: /haberes − descuentos = 850, net pay 844/ },
    { why: "read without lines", bad: { lines: [] }, reason: /./ },
    { why: "of a shape no longer known", bad: { liquido_clp: "844" }, reason: /./ },
  ])("a payslip $why is held, and the others are booked", ({ bad, reason }) => {
    const { payslips, held } = readPayrollParseIndex(index({ rows: [{ ...ROW, source_pdf: OTHER, ...bad }, ROW], failures: [] }));
    expect(payslips.map((p) => p.document)).toEqual([ROW.source_pdf]);
    expect(held).toEqual([{ document: OTHER, code: "unread", reason: expect.stringMatching(reason) as string }]);
  });

  it("a payslip the parser did not read is held with its fault, and so is a copy past its wait", () => {
    const failure = { document: OTHER, code: "unknown_layout", reason: "unknown payroll PDF layout" };
    const { payslips, held } = readPayrollParseIndex(index({ rows: [ROW], failures: [failure], waiting: [WAITS] }), new Date("2030-04-16T00:00:00Z"));
    expect(payslips).toHaveLength(1);
    expect(held).toEqual([failure, { document: WAITS.document, code: "copy", reason: expect.stringMatching(/not on file/) as string }]);
  });

  it("refuses a missing index and one with nothing in it", () => {
    expect(() => readPayrollParseIndex(index({ rows: [], failures: [] }))).toThrow(/no parsed payslips/);
    expect(() => readPayrollParseIndex("/nonexistent/all.json")).toThrow(/run npm run parse:payroll-liquidaciones/);
    expect(readPayrollParseIndex(index({ rows: [], failures: [], waiting: [WAITS] }), new Date("2030-04-14T00:00:00Z"))).toMatchObject({ payslips: [], held: [] });
  });

  it("many payslips of one fault are one notice, whose facts name each", () => {
    const held = Array.from({ length: 60 }, (_, i) => ({ document: `liquidaciones/${2030 + i}/${2030 + i}-01.pdf`, code: "unknown_layout" as const, reason: "x" }));
    const notices = heldPayslipNotices([...held, { document: OTHER, code: "no_text", reason: "x" }]);
    expect(notices.map((n) => [n.subject, n.facts?.length])).toEqual([["review", 61]]);
    expect(notices[0]!.text).toMatch(/^61 payslip document\(s\) wait for you.*income page.*booked before stays.*and \d+ more\.$/);
    expect(notices[0]!.text.length).toBeLessThanOrEqual(INGEST_RUN_STEP_LINE_MAX);
    expect(heldPayslipNotices([])).toEqual([]);
  });
});
