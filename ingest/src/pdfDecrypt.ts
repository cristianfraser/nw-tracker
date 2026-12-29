import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

/** qpdf's exit status for «it wrote the file, with warnings» (a damaged cross-reference table it rebuilt). */
const QPDF_EXIT_WARNINGS = 3;

/**
 * qpdf did not write the document. `wrongPassword` is the one failure another password can cure;
 * qpdf has no status of its own for it (every error exits 2), so it is read from the words qpdf has
 * always printed for it, which the Python decrypter reads too (`cc_pdf_qpdf.py`).
 */
export class PdfDecryptError extends Error {
  constructor(
    message: string,
    readonly wrongPassword: boolean,
    readonly exitCode: number | null
  ) {
    super(message);
    this.name = "PdfDecryptError";
  }
}

/**
 * What qpdf said: the first non-empty line of its stderr (which ends in a blank one), past the
 * warnings it prints before the error that stopped it.
 */
function firstLine(text: string): string | null {
  const lines = text.split("\n").map((l) => l.trim()).filter((l) => l !== "");
  return lines.find((l) => !l.startsWith("WARNING:")) ?? lines[0] ?? null;
}

/**
 * Decrypt `from` into `to` with qpdf. The password goes on stdin (`--password-file=-`, qpdf ≥ 10.2),
 * never on the command line. Returns qpdf's warnings when it wrote the file with some (exit 3): the
 * document is there, and whatever reads it next fails on one it cannot parse. Any other failure
 * removes `to` and throws {@link PdfDecryptError} with qpdf's first line and its exit status; `from`
 * is never touched.
 */
export function decryptPdf(from: string, to: string, password: string): { warnings: string[] } {
  const run = spawnSync("qpdf", ["--decrypt", "--password-file=-", from, to], { input: `${password}\n`, encoding: "utf8", timeout: 60_000 });
  if (run.error) {
    fs.rmSync(to, { force: true });
    const missing = (run.error as NodeJS.ErrnoException).code === "ENOENT";
    throw new PdfDecryptError(missing ? "qpdf is not installed (brew install qpdf)" : `qpdf could not run: ${run.error.message}`, false, null);
  }
  const stderr = run.stderr ?? "";
  if (run.status === 0) return { warnings: [] };
  if (run.status === QPDF_EXIT_WARNINGS && fs.existsSync(to)) {
    return { warnings: stderr.split("\n").map((l) => l.trim()).filter((l) => l !== "") };
  }
  fs.rmSync(to, { force: true });
  const said = firstLine(stderr) ?? firstLine(run.stdout ?? "") ?? "qpdf printed nothing";
  const how = run.status === null ? `killed by ${run.signal ?? "a signal"}` : `exit ${run.status}`;
  throw new PdfDecryptError(`qpdf could not decrypt ${path.basename(from)} (${how}): ${said}`, /invalid password|incorrect password/i.test(stderr), run.status);
}

/** One way a password is written, named so a report can say which opened the file without printing it. */
export type PdfPasswordForm = { form: string; password: string };

/**
 * Decrypt `from` into `to` with the first of `forms` that opens it, in the order given, and return
 * that form's name. Only a refused password moves on to the next form: any other failure (a file
 * qpdf cannot read, qpdf missing) is thrown as it is. When no form opens it, the error lists the
 * forms tried, never a password, with what qpdf said.
 */
export function decryptPdfWithAny(from: string, to: string, forms: readonly PdfPasswordForm[]): { form: string; warnings: string[] } {
  if (forms.length === 0) throw new Error(`no password to try on ${path.basename(from)}`);
  let last: PdfDecryptError | null = null;
  for (const { form, password } of forms) {
    try {
      return { form, ...decryptPdf(from, to, password) };
    } catch (err) {
      if (!(err instanceof PdfDecryptError) || !err.wrongPassword) throw err;
      last = err;
    }
  }
  throw new PdfDecryptError(`${last!.message} — none of the ${forms.length} password forms opened it (${forms.map((f) => f.form).join(", ")})`, true, last!.exitCode);
}
