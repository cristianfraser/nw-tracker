/**
 * qpdf's answers kept as they are: which password form opened a PDF, what qpdf said when none did,
 * and a document it wrote with warnings. The fixtures are empty PDFs locked here with qpdf.
 */
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { decryptPdf, decryptPdfWithAny, PdfDecryptError } from "./pdfDecrypt.js";

/** The home server has qpdf (the statement pipeline needs it); a machine without it skips these. */
const hasQpdf = spawnSync("qpdf", ["--version"]).status === 0;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vitest-pdf-decrypt-"));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

function lockedPdf(name: string, password: string): string {
  const plain = path.join(dir, `plain-${name}`);
  const locked = path.join(dir, name);
  execFileSync("qpdf", ["--empty", plain]);
  execFileSync("qpdf", ["--encrypt", password, "vitest-owner", "256", "--", plain, locked]);
  fs.rmSync(plain);
  return locked;
}

function caught(fn: () => unknown): PdfDecryptError {
  try {
    fn();
  } catch (err) {
    if (err instanceof PdfDecryptError) return err;
    throw err;
  }
  throw new Error("expected a PdfDecryptError");
}

describe.skipIf(!hasQpdf)("decryptPdf", () => {
  it("opens with the right password and leaves the locked file alone", () => {
    const locked = lockedPdf("right.pdf", "vitest-secret");
    const out = path.join(dir, "right.out.pdf");
    expect(decryptPdf(locked, out, "vitest-secret")).toEqual({ warnings: [] });
    expect(fs.readFileSync(out).subarray(0, 5).toString()).toBe("%PDF-");
    expect(fs.existsSync(locked)).toBe(true);
  });

  it("says what qpdf said and its exit status on a wrong password, and writes nothing", () => {
    const locked = lockedPdf("wrong.pdf", "vitest-secret");
    const out = path.join(dir, "wrong.out.pdf");
    const err = caught(() => decryptPdf(locked, out, "vitest-other"));
    expect(err.message).toBe("qpdf could not decrypt wrong.pdf (exit 2): qpdf: " + locked + ": invalid password");
    expect(err.wrongPassword).toBe(true);
    expect(err.exitCode).toBe(2);
    expect(fs.existsSync(out)).toBe(false);
    expect(fs.existsSync(locked)).toBe(true);
  });

  it("names the error that stopped qpdf, past its warnings, on a file that is no PDF", () => {
    const notPdf = path.join(dir, "not-a-pdf.pdf");
    fs.writeFileSync(notPdf, "vitest: not a pdf\n");
    const err = caught(() => decryptPdf(notPdf, path.join(dir, "not.out.pdf"), "vitest-secret"));
    expect(err.wrongPassword).toBe(false);
    expect(err.message).toContain("(exit 2): qpdf: ");
    expect(err.message).not.toContain("WARNING");
  });

  it("keeps a document qpdf wrote with warnings, and returns them", () => {
    const locked = lockedPdf("damaged.pdf", "vitest-secret");
    const bytes = fs.readFileSync(locked);
    // A cross-reference offset that points nowhere: qpdf rebuilds the table and exits 3.
    fs.writeFileSync(locked, Buffer.concat([bytes.subarray(0, bytes.lastIndexOf("startxref")), Buffer.from("startxref\n7\n%%EOF\n")]));
    const out = path.join(dir, "damaged.out.pdf");
    const { warnings } = decryptPdf(locked, out, "vitest-secret");
    expect(warnings.some((w) => w.includes("file is damaged"))).toBe(true);
    expect(fs.existsSync(out)).toBe(true);
  });
});

describe.skipIf(!hasQpdf)("decryptPdfWithAny", () => {
  const forms = [
    { form: "first", password: "vitest-one" },
    { form: "second", password: "vitest-two" },
    { form: "third", password: "vitest-three" },
  ];

  it("tries the forms in order and names the one that opened it", () => {
    for (const { form, password } of forms) {
      const locked = lockedPdf(`any-${form}.pdf`, password);
      expect(decryptPdfWithAny(locked, path.join(dir, `any-${form}.out.pdf`), forms).form).toBe(form);
    }
  });

  it("fails with qpdf's words and the forms tried, never a password, when none opens it", () => {
    const locked = lockedPdf("none.pdf", "vitest-unknown");
    const err = caught(() => decryptPdfWithAny(locked, path.join(dir, "none.out.pdf"), forms));
    expect(err.message).toContain("invalid password");
    expect(err.message).toContain("none of the 3 password forms opened it (first, second, third)");
    for (const f of forms) expect(err.message).not.toContain(f.password);
    expect(fs.existsSync(locked)).toBe(true);
  });

  it("does not go on to the next form on a failure that is not the password", () => {
    const notPdf = path.join(dir, "any-not-a-pdf.pdf");
    fs.writeFileSync(notPdf, "vitest: not a pdf\n");
    const err = caught(() => decryptPdfWithAny(notPdf, path.join(dir, "any-not.out.pdf"), forms));
    expect(err.wrongPassword).toBe(false);
    expect(err.message).not.toContain("password forms");
  });
});
