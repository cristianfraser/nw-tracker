/**
 * The AFC cartola mail: every way the RUT may be its PDF's password opens it, and one no form opens
 * stays staged, locked, to be tried again. Synthetic RUTs; the fixtures are one-page PDFs locked with qpdf.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { afcCartolaDocument, afcCartolaPasswordForms, afcPasswordSentence, retryLockedAfcCartolas, type AfcCartolaPlace } from "./afcCartolas.js";
import { withBrokenXref, writeLockedPdf } from "../test/lockedPdf.js";
import type { MailReader, WantedMail } from "./mailFetcher.js";

/** The home server has qpdf (the statement pipeline needs it); a machine without it skips these. */
const hasQpdf = spawnSync("qpdf", ["--version"]).status === 0;
const RUT = "11.222.333-K";
/** For a test that tries every form twice over: some twenty qpdf processes, seconds on a slow busy machine. */
const EVERY_FORM_TWICE_TIMEOUT_MS = 20_000;
const root = fs.mkdtempSync(path.join(os.tmpdir(), "vitest-afc-cartolas-"));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

let n = 0;
function place(rut = RUT): AfcCartolaPlace & { path: string } {
  const dir = path.join(root, `case-${++n}`);
  return { path: dir, dir: () => dir, rut: () => rut };
}

const lockedBytes = (password: string, text = ""): Buffer => fs.readFileSync(writeLockedPdf(path.join(root, `locked-${++n}.pdf`), password, text));

const mail = (pdfs = ["cartola 1.pdf"]): WantedMail => ({
  uid: 1,
  messageId: "<vitest-afc@example.test>",
  subject: "Cartola cuatrimestral Seguro de Cesantía.",
  date: new Date("2026-06-15T12:00:00Z"),
  kind: "email-cartola",
  mailKey: "2026-06-15-vitest-afc",
  pdfs: pdfs.map((filename, i) => ({ filename, part: String(i + 2) })) as WantedMail["pdfs"],
  csvs: [],
  bodyPart: "1",
});

function reader(bytes: Buffer, body = ""): MailReader & { downloads: number } {
  const r = {
    downloads: 0,
    async part() {
      r.downloads++;
      return { bytes, charset: "utf-8" };
    },
    bodyText: async () => body,
  };
  return r;
}

async function write(at: AfcCartolaPlace, read: MailReader) {
  const doc = afcCartolaDocument(mail(), at);
  if (!("write" in doc)) throw new Error("expected a document to write");
  return doc.write(read);
}

describe.skipIf(!hasQpdf)("the forms a RUT is tried in", () => {
  it("starts with the digits alone and writes a K verifier both ways", () => {
    expect(afcCartolaPasswordForms(RUT)).toEqual([
      { form: "digits", password: "11222333" },
      { form: "digits and verifier (K)", password: "11222333K" },
      { form: "digits-verifier (K)", password: "11222333-K" },
      { form: "dotted digits-verifier (K)", password: "11.222.333-K" },
      { form: "digits and verifier (k)", password: "11222333k" },
      { form: "digits-verifier (k)", password: "11222333-k" },
      { form: "dotted digits-verifier (k)", password: "11.222.333-k" },
      { form: "dotted digits", password: "11.222.333" },
      { form: "first four digits", password: "1122" },
      { form: "last four digits before the verifier", password: "2333" },
    ]);
    expect(afcCartolaPasswordForms("9876543-2").map((f) => f.password)).toEqual(["9876543", "98765432", "9876543-2", "9.876.543-2", "9.876.543", "9876", "6543"]);
    expect(afcCartolaPasswordForms("11222333").map((f) => f.form)).toEqual(["digits", "dotted digits", "first four digits", "last four digits before the verifier"]);
    expect(() => afcCartolaPasswordForms("12-3")).toThrow(/no digits/);
  });

  // One case per form: a form costs one qpdf process per form tried before it, so all of them in one test outran its limit.
  it.each(afcCartolaPasswordForms(RUT))("opens a cartola locked with the RUT's $form, leaving the plain PDF and no locked copy", async ({ password }) => {
    const at = place();
    expect(await write(at, reader(lockedBytes(password)))).toEqual({ written: true });
    expect(fs.readdirSync(at.path)).toEqual(["2026-06-15 cartola 1.pdf"]);
  });
});

describe.skipIf(!hasQpdf)("a cartola no form opens", () => {
  it("stays staged locked, quotes what the mail says about the password, and is not downloaded again", async () => {
    const at = place();
    const first = reader(lockedBytes("vitest-unknown"), "Estimado afiliado.\nLa clave para abrir su cartola son los 4 primeros dígitos. Saludos.");
    const out = await write(at, first);
    if (!("error" in out)) throw new Error("expected an error");
    expect(out.error).toContain("invalid password");
    expect(out.error).toContain("none of the 10 password forms opened it");
    expect(out.error).toContain("kept staged as 2026-06-15 cartola 1.pdf.locked");
    expect(out.error).toContain("the mail says: «La clave para abrir su cartola son los 4 primeros dígitos.»");
    expect(out.error).not.toContain("11222333");
    expect(fs.readdirSync(at.path)).toEqual(["2026-06-15 cartola 1.pdf.locked"]);

    const again = reader(Buffer.from("never read"));
    expect("error" in (await write(at, again))).toBe(true);
    expect(again.downloads).toBe(0);
    expect(fs.readdirSync(at.path)).toEqual(["2026-06-15 cartola 1.pdf.locked"]);
  }, EVERY_FORM_TWICE_TIMEOUT_MS);

  it("says so when the mail names no password", async () => {
    const out = await write(place(), reader(lockedBytes("vitest-unknown"), "Adjuntamos su cartola."));
    expect("error" in out && out.error).toContain("the mail does not say what the password is");
  });

  it("opened with warnings, replaces the locked copy only when it still prints text", async () => {
    const blank = place();
    const out = await write(blank, reader(withBrokenXref(lockedBytes("11222333"))));
    expect("error" in out && out.error).toContain("with warnings and the result does not read");
    expect(fs.readdirSync(blank.path)).toEqual(["2026-06-15 cartola 1.pdf.locked"]);

    const printed = place();
    expect(await write(printed, reader(withBrokenXref(lockedBytes("11222333", "vitest cartola"))))).toEqual({ written: true });
    expect(fs.readdirSync(printed.path)).toEqual(["2026-06-15 cartola 1.pdf"]);
  });

  it("opens on a later fetch, without its mail, once the RUT on file is the right one", async () => {
    const at = place("5.555.555-5");
    await write(at, reader(lockedBytes("11222333")));
    expect(retryLockedAfcCartolas(at)).toEqual([{ file: "2026-06-15 cartola 1.pdf", error: expect.stringContaining("kept staged as 2026-06-15 cartola 1.pdf.locked") }]);
    expect(retryLockedAfcCartolas({ ...at, rut: () => RUT })).toEqual([{ file: "2026-06-15 cartola 1.pdf" }]);
    expect(fs.readdirSync(at.path)).toEqual(["2026-06-15 cartola 1.pdf"]);
    expect(retryLockedAfcCartolas({ ...at, rut: () => RUT })).toEqual([]);
  }, EVERY_FORM_TWICE_TIMEOUT_MS);
});

describe.skipIf(!hasQpdf)("the mail's shape", () => {
  it("takes exactly one PDF", () => {
    expect(afcCartolaDocument(mail([]), place())).toMatchObject({ error: expect.stringContaining("no pdf attachments") });
    expect(afcCartolaDocument(mail(["a.pdf", "b.pdf"]), place())).toMatchObject({ error: expect.stringContaining("a.pdf, b.pdf") });
  });

  it("finds the sentence about the password, or none", () => {
    expect(afcPasswordSentence("Hola. Su contraseña es su RUT sin dígito verificador. Gracias.")).toBe("Su contraseña es su RUT sin dígito verificador.");
    expect(afcPasswordSentence("Adjuntamos su cartola.")).toBeNull();
  });
});
