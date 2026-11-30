import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { hasPayslipCopy, keepPayslipCopy, payslipCopyFile, payslipFile } from "../buk/payslipCopies.js";
import { BUK_PAYSLIPS_SOURCE, bukPayslipPassword, bukPayslipPeriodFromSubject, bukPayslipPrintedPeriod } from "./bukPayslips.js";

describe("Buk payslip mails", () => {
  it("reads the month from the subject, accents and case aside", () => {
    expect(bukPayslipPeriodFromSubject("Liquidación de noviembre 2030 disponible")).toBe("2030-11");
    expect(bukPayslipPeriodFromSubject("LIQUIDACION DE SEPTIEMBRE 2030 DISPONIBLE")).toBe("2030-09");
  });

  it("takes no other mail from the sender", () => {
    for (const subject of ["Completa tu postulación", "Liquidación de brumario 2030 disponible", "Liquidación de noviembre 2030"]) {
      expect(bukPayslipPeriodFromSubject(subject)).toBeNull();
      expect(BUK_PAYSLIPS_SOURCE.kindOf(subject)).toBeNull();
    }
    expect(BUK_PAYSLIPS_SOURCE.kindOf("Liquidación de enero 2031 disponible")).toBe("email-payslip");
  });

  it("reads the month the payslip prints, and refuses none or two", () => {
    expect(bukPayslipPrintedPeriod("Liquidación de Sueldo\nEmpleador: Ejemplo SpA\nMes: Noviembre 2030\n")).toBe("2030-11");
    expect(() => bukPayslipPrintedPeriod("Liquidación de Sueldo\n")).toThrow(/one «Mes:» month/);
    expect(() => bukPayslipPrintedPeriod("Mes: Octubre 2030\nMes: Noviembre 2030")).toThrow(/one «Mes:» month/);
  });

  it("opens the PDF with the RUT's last four digits, without the verifier", () => {
    expect(bukPayslipPassword("12.345.678-9")).toBe("5678");
    expect(bukPayslipPassword("12345678-K")).toBe("5678");
    expect(() => bukPayslipPassword("")).toThrow(/needs the employee's "rut"/);
  });
});

describe("payslip copies", () => {
  let dir: string;
  let saved: string | undefined;
  beforeEach(() => {
    saved = process.env.CFRASER_CSV_DIR;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "nw-payslip-copies-"));
    process.env.CFRASER_CSV_DIR = dir;
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.CFRASER_CSV_DIR;
    else process.env.CFRASER_CSV_DIR = saved;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const stage = (name: string, body: string) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, body);
    return file;
  };

  it("the first copy to arrive is also the month's payslip; the second only a copy", () => {
    expect(keepPayslipCopy("2030-11", "mail", stage("a.tmp", "mailed"))).toEqual({ becamePayslip: true });
    expect(keepPayslipCopy("2030-11", "portal", stage("b.tmp", "portal"))).toEqual({ becamePayslip: false });
    expect(fs.readFileSync(payslipFile("2030-11"), "utf8")).toBe("mailed");
    expect(fs.readFileSync(payslipCopyFile("2030-11", "portal"), "utf8")).toBe("portal");
    expect(path.relative(dir, payslipCopyFile("2030-11", "mail"))).toBe(path.join("liquidaciones", "2030", "sources", "2030-11.mail.pdf"));
    expect(hasPayslipCopy("2030-11", "portal")).toBe(true);
    expect(hasPayslipCopy("2030-10", "portal")).toBe(false);
  });

  it("refuses a malformed month", () => {
    expect(() => payslipFile("2030-13")).toThrow(/YYYY-MM/);
  });
});
