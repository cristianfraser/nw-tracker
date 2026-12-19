import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FINTUAL_DJ1929_SOURCE, fintualDj1929Documents, fintualDj1929TaxYear } from "./fintualDj1929.js";
import type { MailReader, WantedMail } from "./mailFetcher.js";

describe("fintualDj1929TaxYear", () => {
  it("reads the año tributario from the subject, whatever the accents and case", () => {
    expect(fintualDj1929TaxYear("Operación Renta 2026 por tus inversiones en Fintual")).toBe(2026);
    expect(fintualDj1929TaxYear("Operación Renta 2025 por tus inversiones")).toBe(2025);
    expect(fintualDj1929TaxYear("OPERACION RENTA 2027")).toBe(2027);
    expect(fintualDj1929TaxYear("Operación renta 2025: todo lo que necesitas")).toBe(2025);
  });

  it("takes no other mail", () => {
    for (const s of ["Cartola mensual de Acciones", "Operación Renta por tus inversiones", "Tu renta 2026", "Operación Renta 20260"]) {
      expect(fintualDj1929TaxYear(s), s).toBeNull();
      expect(FINTUAL_DJ1929_SOURCE.kindOf(s), s).toBeNull();
    }
  });
});

const mail = (subject: string, csvs: string[]): WantedMail => ({
  uid: 1,
  messageId: "m1",
  subject,
  date: new Date("2026-03-31T12:00:00Z"),
  kind: "email-dj1929-fintual",
  mailKey: "2026-03-31-m1",
  pdfs: [],
  csvs: csvs.map((filename, i) => ({ part: String(i + 2), filename })),
  bodyPart: null,
});

describe("fintualDj1929Documents", () => {
  let dir: string;
  let previous: string | undefined;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "dj1929-fetch-"));
    previous = process.env.CFRASER_CSV_DIR;
    process.env.CFRASER_CSV_DIR = dir;
  });
  afterEach(() => {
    if (previous === undefined) delete process.env.CFRASER_CSV_DIR;
    else process.env.CFRASER_CSV_DIR = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("skips quietly a mail with no dj1929 csv", () => {
    const docs = fintualDj1929Documents(mail("Operación renta 2025: todo lo que necesitas", ["otros.csv"]));
    expect(docs).toEqual([{ key: "2026-03-31-m1", skip: "no dj1929 csv attachment" }]);
    expect(fintualDj1929Documents(mail("Operación Renta 2026 por tus inversiones", []))).toEqual([{ key: "2026-03-31-m1", skip: "no dj1929 csv attachment" }]);
  });

  it("fails a mail with two dj1929 csv files", () => {
    const [doc] = fintualDj1929Documents(mail("Operación Renta 2026 por tus inversiones", ["dj1929_a.csv", "dj1929_b.csv"]));
    expect(doc).toHaveProperty("error");
  });

  it("stages the csv under the subject's year, date-prefixed, never the attachment's year", async () => {
    const [doc] = fintualDj1929Documents(mail("Operación Renta 2025 por tus inversiones", ["dj1929_formato_sii_2024.csv", "detalle_operaciones_2024.csv"]));
    if (!doc || !("write" in doc)) throw new Error("expected a writable document");
    expect(doc.file).toBe(path.join("2025", "2026-03-31 dj1929_formato_sii_2024.csv"));
    const bytes = Buffer.from("13;x\r\n");
    const read: MailReader = { part: async (part) => ({ bytes: part === "2" ? bytes : Buffer.from("other"), charset: "utf-8" }), bodyText: async () => "" };
    expect(await doc.write(read)).toEqual({ written: true });
    const target = path.join(dir, "dj1929-broker-files", "fintual", "2025", "2026-03-31 dj1929_formato_sii_2024.csv");
    expect(fs.readFileSync(target)).toEqual(bytes);
    expect(await doc.write(read)).toHaveProperty("already");
  });
});
