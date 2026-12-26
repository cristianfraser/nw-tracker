import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { dayOfName, readCapture, stageDocuments, stageSettings } from "./capture.js";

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

  it("turns on a source whose session documents were kept", () => {
    put("setup.json", { version: 1, sources: { santander: { enabled: false }, buk: { enabled: false } } });
    put("santander-movements/imported/card-movements-2025-01-01T00-00-00.json", {});
    const capture = readCapture(captured);
    stageSettings(capture, work, new Date("2026-01-15T12:00:00Z"));
    expect(read("setup.json")).toMatchObject({ sources: { santander: { enabled: true }, buk: { enabled: false } } });
  });

  it("refuses two documents that would land on one name", () => {
    put("cartolas-cuenta-vista/2025-01-31 x.pdf");
    put("cartolas-linea-credito/2025-01-31 x.pdf");
    expect(() => readCapture(captured)).toThrow(/would both be/);
  });
});
