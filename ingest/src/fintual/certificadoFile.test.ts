import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { certificadoInvestments, installFintualCertificado, isFintualCertificado, readCertificadoFile } from "./certificadoFile.js";
import { certificadoCsv, certLine, CERTIFICADO_HEADER } from "./certificado.testHelper.js";

const A = { id: "9000101", name: " Vitest Casa", fund: "Fondo Uno", serie: "A" };
const B = { id: "9000102", name: "Vitest Retiro APV-A", fund: "Fondo Dos", serie: "APV" };

const older = [certLine(A, "2030-01-02", { in: 10, held: 10 }), certLine(A, "2030-01-03", { held: 10 }), certLine(B, "2030-01-02", { in: 5, held: 5 }), certLine(B, "2030-01-03", { held: 5 })];
const newer = [certLine(A, "2030-01-03", { held: 10 }), certLine(A, "2030-01-04", { out: 4, held: 6 })];

describe("readCertificadoFile", () => {
  it("reads the investments: name, fund, régimen, last balance and each day's valor cuota", () => {
    expect(certificadoInvestments(readCertificadoFile(certificadoCsv([...older, certLine(B, "2030-01-04", { in: 1.5, held: 6.5, value: 1001.25 })])))).toEqual([
      { id: A.id, name: "Vitest Casa", apv_regime: null, holdings: [{ fund: "Fondo Uno", serie: "A" }], last_day: "2030-01-03", units_balance: 10, unit_values: [["2030-01-02", 1000], ["2030-01-03", 1000]] },
      { id: B.id, name: B.name, apv_regime: "a", holdings: [{ fund: "Fondo Dos", serie: "APV" }], last_day: "2030-01-04", units_balance: 6.5, unit_values: [["2030-01-02", 1000], ["2030-01-03", 1000], ["2030-01-04", 1001.25]] },
    ]);
  });

  it("reads a day of two movements, whose lines print one balance", () => {
    const text = certificadoCsv([certLine(A, "2030-01-02", { in: 1, held: 3 }), certLine(A, "2030-01-02", { in: 2, held: 3 })]);
    expect(certificadoInvestments(readCertificadoFile(text))[0]).toMatchObject({ units_balance: 3, unit_values: [["2030-01-02", 1000]] });
  });

  it.each([
    ["a day missing its movement", [older[0]!, certLine(A, "2030-01-03", { held: 12 })], /9000101.*2030-01-03/],
    ["two balances on one day", [certLine(A, "2030-01-02", { in: 1, held: 1 }), certLine(A, "2030-01-02", { in: 1, held: 2 })], /two balances/],
    ["a cut line", [older[0]!, "03/01/2030,12:00:00,9000101"], /line 3: 3 cells/],
    ["a cell that is no number", [older[0]!.replace("$0", "gratis")], /is no number/],
    ["a line with no date", [older[0]!.replace("02/01/2030", "")], /line 2: no date/],
    ["no lines", [], /no lines/],
  ])("refuses %s", (_what, lines, why) => {
    expect(() => readCertificadoFile(certificadoCsv(lines))).toThrow(why);
  });

  it("knows a certificado by its columns", () => {
    expect(isFintualCertificado(CERTIFICADO_HEADER)).toBe(true);
    expect(isFintualCertificado("Fecha,Ticker,Monto\n1,2,3")).toBe(false);
    expect(isFintualCertificado("")).toBe(false);
  });
});

describe("installFintualCertificado", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });
  const place = () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "vitest-cert-file-"));
    dirs.push(d);
    return path.join(d, "certificado.csv");
  };
  const install = (...texts: string[]) => {
    const at = place();
    for (const t of texts) installFintualCertificado(at, t);
    return fs.readFileSync(at, "utf8");
  };

  it("takes the newer one as it is when it states every day of the older, in either order", () => {
    const [short, long] = [certificadoCsv(older), certificadoCsv([...older, newer[1]!, certLine(B, "2030-01-04", { held: 5 })])];
    expect(install(short, long)).toBe(long);
    expect(install(long, short)).toBe(long);
  });

  it("keeps the days and the investments only the older one states, the same in either order", () => {
    const text = install(certificadoCsv(older), certificadoCsv(newer));
    expect(install(certificadoCsv(newer), certificadoCsv(older))).toBe(text);
    const read = certificadoInvestments(readCertificadoFile(text));
    expect(read.find((i) => i.id === A.id)).toMatchObject({ last_day: "2030-01-04", units_balance: 6 });
    expect(read.find((i) => i.id === A.id)!.unit_values).toHaveLength(3);
    expect(read.find((i) => i.id === B.id)).toMatchObject({ units_balance: 5 });
  });

  it("says nothing changed the second time", () => {
    const at = place();
    expect(installFintualCertificado(at, certificadoCsv(older))).toEqual({ lines: 4, changed: true, kept: 0 });
    expect(installFintualCertificado(at, certificadoCsv(older)).changed).toBe(false);
  });

  it("does not join another person's: no investment of the two is the same", () => {
    const at = place();
    const mine = certificadoCsv(older.slice(0, 2));
    installFintualCertificado(at, mine);
    expect(() => installFintualCertificado(at, certificadoCsv(older.slice(2)))).toThrow(/no investment in common/);
    expect(fs.readFileSync(at, "utf8")).toBe(mine);
  });

  it("changes nothing when the file does not read, or the two contradict each other", () => {
    const at = place();
    installFintualCertificado(at, certificadoCsv(older));
    expect(() => installFintualCertificado(at, certificadoCsv([certLine(A, "2030-01-02", { in: 1, held: 1 }), certLine(A, "2030-01-05", { held: 9 })]))).toThrow();
    // Its first day opens with another balance than the days before it end with.
    expect(() => installFintualCertificado(at, certificadoCsv([certLine(A, "2030-01-04", { held: 99 })]))).toThrow(/2030-01-04/);
    expect(fs.readFileSync(at, "utf8")).toBe(certificadoCsv(older));
  });
});
