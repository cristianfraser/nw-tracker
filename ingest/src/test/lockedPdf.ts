/** PDFs for tests, built here and locked with qpdf: one page, with a line of text or blank. */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

function onePagePdf(text: string): string {
  const content = text === "" ? "" : `BT /F1 12 Tf 72 700 Td (${text}) Tj ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let out = "%PDF-1.4\n";
  const offsets = objects.map((o, i) => {
    const at = out.length;
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
    return at;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  return `${out}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
}

/**
 * Write a one-page PDF locked with `password` to `file`. AES-128, not 256: the 256-bit key derivation
 * is slow on purpose, and a test that tries many passwords pays it on every try.
 */
export function writeLockedPdf(file: string, password: string, text = ""): string {
  const plain = path.join(path.dirname(file), `plain-${path.basename(file)}`);
  fs.writeFileSync(plain, onePagePdf(text));
  execFileSync("qpdf", ["--encrypt", password, "vitest-owner", "128", "--use-aes=y", "--", plain, file]);
  fs.rmSync(plain);
  return file;
}

/** The same bytes with a cross-reference offset that points nowhere: qpdf rebuilds the table and exits 3. */
export function withBrokenXref(bytes: Buffer): Buffer {
  return Buffer.concat([bytes.subarray(0, bytes.lastIndexOf("startxref")), Buffer.from("startxref\n7\n%%EOF\n")]);
}
