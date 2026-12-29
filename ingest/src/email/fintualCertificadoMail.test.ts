import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { certificadoCsv, certLine } from "../fintual/certificado.testHelper.js";
import { resolveFintualCertificadoCsvPath } from "../fintual/certificado.js";
import { FINTUAL_CERTIFICADO_SOURCE } from "./fintualCertificadoMail.js";
import { FINTUAL_ACCIONES_SOURCE } from "./fintualDocs.js";
import type { MailWriteOutcome, WantedMail } from "./mailFetcher.js";

const GOAL = { id: "9000101", name: "Vitest Casa", fund: "Fondo Uno", serie: "A" };
const JANUARY = certificadoCsv([certLine(GOAL, "2030-01-02", { in: 10, held: 10 }), certLine(GOAL, "2030-01-03", { held: 10 })]);
const FEBRUARY = certificadoCsv([certLine(GOAL, "2030-01-03", { held: 10 }), certLine(GOAL, "2030-02-01", { in: 1, held: 11 })]);

describe("Fintual's certificado de transacciones by mail", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "vitest-cert-mail-"));
    vi.stubEnv("CFRASER_CSV_DIR", dir);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** Writes the document of a mail of `day` that carries these CSV files. */
  async function receive(day: string, ...csvs: string[]): Promise<MailWriteOutcome> {
    const mail: WantedMail = {
      uid: 1,
      messageId: day,
      subject: "Certificado de Transacciones",
      date: new Date(`${day}T12:00:00Z`),
      kind: "email-fondos-certificado",
      mailKey: `${day}-id`,
      pdfs: [],
      csvs: csvs.map((_, i) => ({ part: String(i), filename: `archivo ${i}.csv` })),
      bodyPart: null,
    };
    const [doc, ...more] = FINTUAL_CERTIFICADO_SOURCE.documents(mail);
    if (!doc || !("write" in doc) || more.length > 0) throw new Error("expected one document");
    return doc.write({ part: async (part) => ({ bytes: Buffer.from(csvs[Number(part)]!), charset: "utf-8" }), bodyText: async () => "" });
  }
  const kept = () => (fs.existsSync(path.join(dir, "fintual-certificado")) ? fs.readdirSync(path.join(dir, "fintual-certificado")).sort() : []);
  const installed = () => {
    const at = resolveFintualCertificadoCsvPath();
    return at === null ? null : fs.readFileSync(at, "utf8");
  };

  it("takes the funds' certificado by its subject, and leaves the shares' to its own source", () => {
    expect(FINTUAL_CERTIFICADO_SOURCE.query).toEqual({ from: "hola@fintual.com", subject: "Certificado" });
    expect(FINTUAL_CERTIFICADO_SOURCE.senderAddress).toBe("hola@fintual.com");
    expect(FINTUAL_CERTIFICADO_SOURCE.kindOf("Certificado de Transacciones")).not.toBeNull();
    const shares = "Certificado de transacciones y eventos de capital en Acciones";
    expect(FINTUAL_CERTIFICADO_SOURCE.kindOf(shares)).toBeNull();
    expect(FINTUAL_ACCIONES_SOURCE.kindOf(shares)).not.toBeNull();
    expect(FINTUAL_CERTIFICADO_SOURCE.kindOf("Certificado de residencia")).toBeNull();
  });

  it("keeps each file and installs both joined, whichever comes first", async () => {
    expect(await receive("2030-01-04", JANUARY)).toEqual({ written: true });
    expect(await receive("2030-02-02", "Otra,Cosa\n1,2", FEBRUARY)).toEqual({ written: true });
    expect(kept()).toEqual(["2030-01-04-id certificado.csv", "2030-02-02-id certificado.csv"]);
    const joined = installed();
    expect(joined).toContain("02/01/2030");
    expect(joined).toContain("01/02/2030");

    fs.rmSync(path.join(dir, "fintual-certificado-de-transacciones.csv"));
    await receive("2030-02-02", FEBRUARY);
    await receive("2030-01-04", JANUARY);
    expect(installed()).toBe(joined);
  });

  it("fails on a file that does not add up or is no certificado, keeping nothing of it", async () => {
    await receive("2030-01-04", JANUARY);
    const broken = certificadoCsv([certLine(GOAL, "2030-02-01", { held: 10 }), certLine(GOAL, "2030-02-02", { held: 11 })]);
    expect(await receive("2030-02-03", broken)).toEqual({ error: expect.stringMatching(/not installed: investment 9000101/) });
    expect(await receive("2030-02-04", "Otra,Cosa\n1,2")).toEqual({ error: expect.stringMatching(/one was expected/) });
    expect(await receive("2030-02-05", JANUARY, FEBRUARY)).toEqual({ error: expect.stringMatching(/one was expected/) });
    expect(kept()).toHaveLength(1);
    expect(installed()).toBe(JANUARY);
  });
});
