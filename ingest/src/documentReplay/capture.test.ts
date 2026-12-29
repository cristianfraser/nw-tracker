import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { stagedCheckingMovementFiles } from "../santander/checkingMovements.js";
import { dayOfName, isPublicDocument, readCapture, stageDocuments, stageSettings } from "./capture.js";

let root: string;
let captured: string;
let work: string;

function put(rel: string, content: unknown = "x"): void {
  const file = path.join(captured, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
}

const read = (rel: string): unknown => {
  // json-ok: a file this suite staged
  return JSON.parse(fs.readFileSync(path.join(work, rel), "utf8")) as unknown;
};
const staged = (rel: string) => fs.existsSync(path.join(work, rel));

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "nw-capture-test-"));
  captured = path.join(root, "captured");
  work = path.join(root, "work");
  fs.mkdirSync(captured);
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe("dayOfName", () => {
  it("reads a day, a month's last day, a leading year's, or nothing", () => {
    expect(dayOfName("2024-02-10 cartola cuenta corriente 1.pdf")).toBe("2024-02-10");
    expect(dayOfName("2024-02.mail.pdf")).toBe("2024-02-29");
    expect(dayOfName("2023 certificado 7.pdf")).toBe("2023-12-31");
    expect(dayOfName("card-movements-2025-03-04T01-02-03.json")).toBe("2025-03-04");
    expect(dayOfName("cotizaciones-latest.pdf")).toBeNull();
  });
});

describe("a capture put back as its fetchers left it", () => {
  it("sends filed statements to the inbox, a Lider one under the name that states its issuer", () => {
    put("cc-cards.json", { lider_filename_last4s: ["0002"], import_redirect_last4: { "0003": "0001" } });
    put("credit-card-statements/0001/usd/2025-01-20 estado de cuenta tarjeta usd 0001.pdf");
    put("credit-card-statements/0002/clp/2025-01-25 estado de cuenta tarjeta 0002.pdf");
    put("cartolas-cuenta-vista/2025-01-31 cartola cuenta vista 9.pdf");
    const capture = readCapture(captured);
    stageSettings(capture, work, new Date("2026-01-15T12:00:00Z"));
    const counts = stageDocuments(capture, capture.documents, work);
    expect(fs.readdirSync(path.join(work, "inbox")).sort()).toEqual([
      "2025-01-20 estado de cuenta tarjeta usd 0001.pdf",
      "2025-01-31 cartola cuenta vista 9.pdf",
      "lider-2025-01-25 estado de cuenta tarjeta 0002.pdf",
    ]);
    expect(Object.fromEntries(counts)).toEqual({ santanderDocs: 2, liderStatements: 1 });
    // What a person declared stays; what the organizer learned from the statements goes.
    expect(read("cc-cards.json")).toMatchObject({ import_redirect_last4: { "0003": "0001" } });
    expect(read("cc-cards.json")).not.toHaveProperty("lider_filename_last4s");
  });

  it("undoes the archives and stamps, and carries no ledger, cursor or cache", () => {
    put("apple-mail/imported/2025-05-01-_a@x_.json", {});
    put("lider-boletas/staged/2025-05-02-_b_/Boleta.pdf");
    put("lider-boletas/staged/2025-05-02-_b_/imported.json", {});
    put("fintual-acciones/cartolas/2025-04-30 cartola.pdf");
    put("fintual-acciones/.recorded.json", {});
    for (const state of [".scraper-documents.json", "mail-cursor/a.json", "mail-pending/a/b.json", "cc-statements-parsing-output/x.json", "payroll-parsing-output/all.json"]) put(state, {});
    put("some-new-source/2025-01-01.json", {});
    const capture = readCapture(captured);
    stageDocuments(capture, capture.documents, work);
    expect(staged("apple-mail/2025-05-01-_a@x_.json")).toBe(true);
    expect(fs.readdirSync(path.join(work, "lider-boletas/staged/2025-05-02-_b_"))).toEqual(["Boleta.pdf"]);
    expect(fs.readdirSync(path.join(work, "fintual-acciones"))).toEqual(["cartolas"]);
    expect(fs.readdirSync(work).sort()).toEqual(["apple-mail", "fintual-acciones", "lider-boletas"]);
    expect(capture.leftOut).toEqual(["some-new-source"]);
  });

  it("names a cached mail's attachment by the new installation's folder", () => {
    put("mail-cache/m__s/1.json", { id: "mid:1", format: 1, mail: { sent_at_chile: "2025-06-01 10:00", attachments: [{ filename: "a.pdf", file: "/elsewhere/cfraser/m/attachments/a.pdf", text: "t" }] } });
    put("m/attachments/a.pdf");
    const capture = readCapture(captured);
    stageDocuments(capture, capture.documents, work);
    expect(read("mail-cache/m__s/1.json")).toMatchObject({ mail: { attachments: [{ file: path.join(work, "m/attachments/a.pdf") }] } });
    expect(staged("m/attachments/a.pdf")).toBe(true);
  });

  it("stages the chosen mails of a broker scan, and the rest of it in a later arrival", () => {
    const mail = (id: string, day: string) => ({ message_id: id, date: `${day}T10:00:00.000Z` });
    put("broker-emails/scan-1.json", [mail("a", "2024-01-01"), mail("b", "2025-01-01")]);
    const capture = readCapture(captured);
    const [a, b] = capture.documents;
    expect([a!.day, b!.day]).toEqual(["2024-01-01", "2025-01-01"]);
    stageDocuments(capture, [b!], work);
    expect(read("broker-emails/scan-1.json")).toEqual([mail("b", "2025-01-01")]);
    stageDocuments(capture, [a!], work);
    expect(read("broker-emails/scan-1.json")).toEqual([mail("b", "2025-01-01"), mail("a", "2024-01-01")]);
  });

  describe("payslips' stored readings", () => {
    const sha = (text: string) => createHash("sha256").update(text).digest("hex");
    const reading = (of: string, pdf: string, inner = sha(pdf)) => put(`payroll-parsing-output/per-pdf/${sha(pdf)}.json`, { source_pdf: of, pdf_sha256: inner, parsed: {} });
    const MARCH = "liquidaciones/2030/2030-03.pdf";
    const COPY = "liquidaciones/2030/sources/2030-03.mail.pdf";

    it("are taken with the payslip, or the copy of one, whose bytes and path they name, in its arrival", () => {
      put(MARCH, "march");
      put(COPY, "march, mailed");
      reading(MARCH, "march");
      reading(COPY, "march, mailed");
      put("payroll-parsing-output/all.json", {});
      const { documents, leftOut } = readCapture(captured);
      expect(documents.map((d) => [d.kind, d.day, d.to, d.together])).toEqual([
        ["payslip", "2030-03-31", MARCH, MARCH],
        ["payslip", "2030-03-31", COPY, COPY],
        ...[["march", MARCH], ["march, mailed", COPY]]
          .map(([pdf, of]) => ["payslip", "2030-03-31", `payroll-parsing-output/per-pdf/${sha(pdf!)}.json`, of])
          .sort((a, b) => (a[2]! < b[2]! ? -1 : 1)),
      ]);
      expect(leftOut).toEqual([]);
    });

    it("come with what a person typed, answered and has not answered yet, so that nothing is asked again", () => {
      put("liquidaciones/2030/2030-05-taller.typed.json", { parsed: {} });
      put("payslips-waiting/2030-06-02-abc.pdf");
      put("payslip-answers.json", { version: 1, labels: [] });
      const { documents, settings, leftOut } = readCapture(captured);
      expect(documents.map((d) => [d.kind, d.day, d.to])).toEqual([
        ["payslip", "2030-05-31", "liquidaciones/2030/2030-05-taller.typed.json"],
        ["payslip", "2030-06-02", "payslips-waiting/2030-06-02-abc.pdf"],
      ]);
      expect([settings, leftOut]).toEqual([["payslip-answers.json"], []]);
    });

    it("are left out by name when no captured payslip has those bytes at that path", () => {
      put(MARCH, "march, replaced");
      reading(MARCH, "march");
      reading("liquidaciones/2030/2030-04.pdf", "march, replaced");
      const { documents, leftOut } = readCapture(captured);
      expect(documents.map((d) => d.to)).toEqual([MARCH]);
      expect(leftOut).toEqual([sha("march"), sha("march, replaced")].sort().map((h) => `payroll-parsing-output/per-pdf/${h}.json`));
    });

    it("are refused when the file's name is not the PDF it says it read", () => {
      put(MARCH, "march");
      reading(MARCH, "march", sha("another"));
      expect(() => readCapture(captured)).toThrow(/names another PDF/);
    });
  });

  it("turns on a source whose session documents were kept", () => {
    put("setup.json", { version: 1, sources: { santander: { enabled: false }, buk: { enabled: false } } });
    put("santander-movements/imported/card-movements-2025-01-01T00-00-00.json", {});
    const capture = readCapture(captured);
    stageSettings(capture, work, new Date("2026-01-15T12:00:00Z"));
    expect(read("setup.json")).toMatchObject({ sources: { santander: { enabled: true }, buk: { enabled: false } } });
  });

  it("turns the mail on where captured mails were kept, and leaves it off where none were", () => {
    put("setup.json", { version: 1, sources: { mail: { enabled: false } } });
    stageSettings(readCapture(captured), work, new Date("2026-01-15T12:00:00Z"));
    expect(read("setup.json")).toMatchObject({ sources: { mail: { enabled: false } } });
    put("apple-mail/imported/2025-05-01-_a@x_.json", {});
    stageSettings(readCapture(captured), work, new Date("2026-01-15T12:00:00Z"));
    expect(read("setup.json")).toMatchObject({ sources: { mail: { enabled: true } } });
  });

  it("puts the sites' stored answers back in their folders, by the Chile day they were read", () => {
    put("setup.json", { version: 1, sources: { "afp-uno": { enabled: false }, metlife: { enabled: false } } });
    const kept = [
      "afp-uno-certs/2025-05-12-cotizaciones.pdf",
      "afp-uno-certs/2025-05-12-movimientos.pdf",
      "afp-uno-certs/read-2025-05-13T02-30-00-000Z-cotizaciones.pdf",
      "afp-uno-certs/read-2025-05-13T02-30-00-000Z-movimientos.pdf",
      "afp-uno-readings/account-2025-05-13T02-30-00-000Z.jsonl",
      "buda-readings/account-2025-05-13T02-30-00-000Z.jsonl",
      "fintual-readings/catalog-2025-05-13T02-30-00-000Z.jsonl",
      "fintual-readings/goals-2025-05-13T02-30-00-000Z.jsonl",
      "fintual-readings/positions-2025-05-13T02-30-00-000Z.jsonl",
      "fund-name-readings/Vitest_Harbor-0a1b2c3d-2025-05-13T02-30-00-000Z.jsonl",
    ];
    for (const rel of kept) put(rel);
    put("afp-uno-certs/incoming/2025-05-13T02-30-00-000Z-movimientos.pdf");
    put("metlife-captures/read-2025-05-13T02-30-00/credits.json", {});
    put("metlife-captures/2025-01-01T00-00-00/001-x.json", {});
    const capture = readCapture(captured);
    stageSettings(capture, work, new Date("2026-01-15T12:00:00Z"));
    stageDocuments(capture, capture.documents, work);
    const metlife = "metlife-readings/read-2025-05-13T02-30-00";
    expect(capture.documents.map((d) => d.to).sort()).toEqual([...kept, metlife].sort());
    expect(new Set(capture.documents.filter((d) => d.to !== metlife).map((d) => d.day))).toEqual(new Set(["2025-05-12"]));
    expect(capture.documents.filter((d) => d.together === "afp-uno 2025-05-12")).toHaveLength(5);
    expect(capture.documents.filter((d) => d.kind === "exchange-reading").map((d) => [d.fetchedBy, d.together])).toEqual([["budaApi", undefined]]);
    expect(staged(`${metlife}/credits.json`)).toBe(true);
    expect(capture.documents.filter(isPublicDocument).map((d) => d.kind).sort()).toEqual(["fintual-catalog", "fund-name-lookup"]);
    expect(read("setup.json")).toMatchObject({ sources: { "afp-uno": { enabled: true }, metlife: { enabled: true }, fintual: { enabled: true }, buda: { enabled: true } } });
  });

  it("takes AFP UNO's whole history by its Chile day, in one arrival with all of the AFP's documents", () => {
    put("setup.json", { version: 1, sources: {} });
    put("afp-uno-certs/whole-2025-05-13T02-30-00-000Z-cotizaciones.pdf");
    put("afp-uno-certs/whole-2025-05-13T02-30-00-000Z-movimientos.pdf");
    put("afp-uno-certs/2025-08-10-movimientos.pdf");
    put("afp-uno-readings/account-2025-05-13T02-30-00-000Z.jsonl");
    const { documents } = readCapture(captured);
    expect(documents.map((d) => [d.day, d.from === d.to, d.together])).toEqual([["2025-05-12", true, "afp-uno"], ["2025-08-10", true, "afp-uno"], ["2025-05-12", true, "afp-uno"], ["2025-05-12", true, "afp-uno"]]);
  });

  it("takes AFP certificates of any name by what they print: a whole life is a source of its own", () => {
    put("setup.json", { version: 1, sources: {} });
    const certificate = (title: string, day: string, from: string, row: string) => `${title}\nFolio de Certificación Nº: 1A\n${day}
AFP UNO, certifica que el afiliado PERSONA DE PRUEBA R.U.T.: 11.111.111-1. Registra en su cuenta
comprendido entre ${from} y 05/2025. Desde ${from} Hasta 05/2025 Fecha Afiliación al Sistema : 02/03/2020\n${row}\n`;
    put("afp-uno-certs/one (2).pdf", certificate("CERTIFICADO COTIZACIONES", "12 de mayo de 2025", "01/2020", " 04-2025 NORMAL 12/05/2025 1.000 10,00 100,00 22.222.222-2 G1"));
    put("afp-uno-certs/two.pdf", certificate("CERTIFICADO DE MOVIMIENTOS CUENTA", "12 de mayo de 2025", "01/2020", " 04-2025 Abono 110101 Cotizacion 1.000 10,00 100,00 22.222.222-2 G1"));
    put("afp-uno-certs/holiday.pdf");
    put("afp-uno-certs/2025-08-10-movimientos.pdf");
    const { documents } = readCapture(captured, (file) => fs.readFileSync(file, "utf8"));
    expect(documents.map((d) => [path.basename(d.to), d.day, d.fetchedBy, d.together])).toEqual([
      ["2025-08-10-movimientos.pdf", "2025-08-10", null, "afp-uno"],
      ["one (2).pdf", "2025-05-12", "afpUno", "afp-uno"],
      ["two.pdf", "2025-05-12", "afpUno", "afp-uno"],
      ["holiday.pdf", null, null, "afp-uno"],
    ]);
  });

  it("takes an exchange's history and the details of its trades, which no fetch brings", () => {
    const kept = ["buda/buda-history.csv", "buda/buda-trade-details-2025-05-12.json"];
    for (const rel of [...kept, "buda/notes.txt"]) put(rel);
    const { documents } = readCapture(captured);
    expect(documents.map((d) => [d.kind, d.fetchedBy, d.to, d.together])).toEqual(kept.map((to) => ["exchange-history", null, to, "buda"]));
  });

  it("keeps the checking listings apart under the name their importer reads, in the order of their times", () => {
    const days = ["2025-05-12", "2025-05-13"];
    for (const day of days) {
      const rel = `checking-ultimos-movimientos/imported/${day} ultimos movimientos-Cuenta Corriente.xlsx`;
      put(rel, day);
      const at = new Date(`${day}T22:30:00Z`);
      fs.utimesSync(path.join(captured, rel), at, at);
    }
    const capture = readCapture(captured);
    stageDocuments(capture, capture.documents, work);
    const listed = stagedCheckingMovementFiles(path.join(work, "inbox"));
    expect(listed.map((f) => fs.readFileSync(f, "utf8"))).toEqual(days);
    expect(listed.map((f) => fs.statSync(f).mtime.toISOString().slice(0, 10))).toEqual(days);
  });

  it("refuses a checking listing whose time was lost in the copy", () => {
    put("checking-ultimos-movimientos/imported/2020-05-12 ultimos movimientos-Cuenta Corriente.xlsx");
    expect(() => readCapture(captured)).toThrow(/without the files' times\. Copy it again with them \(cp -p/);
  });

  it("puts Fintual's certificate of transactions where its installer finds it, and carries the building's senders", () => {
    put("fintual-certificado-de-transacciones.csv", "fecha\n");
    put("hoa-mail.json", {});
    const capture = readCapture(captured);
    stageSettings(capture, work, new Date("2026-01-15T12:00:00Z"));
    stageDocuments(capture, capture.documents, work);
    expect(capture.leftOut).toEqual([]);
    expect(staged("hoa-mail.json")).toBe(true);
    expect(staged("inbox/certificado_de_transacciones.csv")).toBe(true);
  });

  it("refuses two documents that would land on one name", () => {
    put("cartolas-cuenta-vista/2025-01-31 x.pdf");
    put("cartolas-linea-credito/2025-01-31 x.pdf");
    expect(() => readCapture(captured)).toThrow(/would both be/);
  });
});
