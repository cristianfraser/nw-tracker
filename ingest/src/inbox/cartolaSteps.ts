/**
 * The inbox pipeline's two cartola steps (`pipelineMain.ts`): which documents they send, and how a
 * failure counts. An ordinary run sends the PDFs the organizer filed in this run plus the cartolas
 * still pending (`santander/cartolaPending.ts`: refused or unreadable before), each format by its
 * own list — an empty list sends none of that format, so a PDF arriving alone never sends the xlsx
 * history (an xlsx reaches the folder only through the account's upload). `--checking` / `--cuenta-vista` send every document on disk (the explicit cross-check of
 * the history). A failing cartola step never stops the pipeline: the rest runs and the pipeline
 * exits non-zero at the end (`deferStepFailure`).
 */

export type CheckingCartolaStepInput = {
  force: boolean;
  skipCheckingPdf: boolean;
  skipPdfParse: boolean;
  dryRun: boolean;
  /** PDF basenames the organizer filed this run. */
  pdfFiled: readonly string[];
  /** Documents still pending (refused or unreadable before). */
  pending: readonly string[];
};

import fs from "node:fs";

/** A script of `ingest/package.json` and the arguments after it: what the pipeline runs as a step. */
export type IngestScriptStep = { script: string; args: string[] };

const isXlsx = (doc: string) => /\.xlsx$/i.test(doc);
const unique = (docs: readonly string[]) => [...new Set(docs)];

/** The `import:checking-cartolas` step of this run, or null when there is nothing to send. */
export function checkingCartolaStep(o: CheckingCartolaStepInput): IngestScriptStep | null {
  const args: string[] = [];
  if (o.force) {
    if (o.skipCheckingPdf) args.push("--xlsx-only");
  } else {
    const xlsx = unique(o.pending.filter(isXlsx));
    const pdf = o.skipCheckingPdf ? [] : unique([...o.pdfFiled, ...o.pending.filter((d) => !isXlsx(d))]);
    if (xlsx.length === 0 && pdf.length === 0) return null;
    args.push(`--only-xlsx=${xlsx.join(",")}`);
    if (pdf.length > 0) args.push(`--only-pdf=${pdf.join(",")}`);
    else args.push("--xlsx-only");
  }
  if (o.skipPdfParse) args.push("--skip-pdf-parse");
  if (o.dryRun) args.push("--dry-run");
  return { script: "import:checking-cartolas", args };
}

export type CuentaVistaCartolaStepInput = {
  force: boolean;
  skipPdfParse: boolean;
  dryRun: boolean;
  pdfFiled: readonly string[];
  pending: readonly string[];
};

/** The `import:cuenta-vista-cartolas` step of this run, or null when there is nothing to send. */
export function cuentaVistaCartolaStep(o: CuentaVistaCartolaStepInput): IngestScriptStep | null {
  const args: string[] = [];
  if (!o.force) {
    const pdf = unique([...o.pdfFiled, ...o.pending]);
    if (pdf.length === 0) return null;
    args.push(`--only-pdf=${pdf.join(",")}`);
  }
  if (o.skipPdfParse) args.push("--skip-pdf-parse");
  if (o.dryRun) args.push("--dry-run");
  return { script: "import:cuenta-vista-cartolas", args };
}

/**
 * Whether the inbox holds a PDF the organizer would read (it reads `inbox/*.pdf`; matched here
 * whatever the case, so a doubt runs it). None: the organizer would file nothing and write an empty
 * manifest, so the pipeline skips it.
 */
export function inboxHoldsPdf(inboxDir: string): boolean {
  return fs.existsSync(inboxDir) && fs.readdirSync(inboxDir).some((name) => /\.pdf$/i.test(name));
}

/** A step whose failure is reported at the end, not by stopping the pipeline: the first non-zero code is kept. */
export function deferStepFailure(deferred: number, code: number): number {
  return deferred !== 0 ? deferred : code;
}

/**
 * What the pipeline does after the inbox organizer: `exit` when it failed without writing its
 * manifest (a crash: nothing is known about what it filed), or failed with no error to report;
 * `defer` when it left PDFs unplaced (its manifest's `errors`): they are the step's problems, the
 * files stay in the inbox and fail the step every run, and the pipeline goes on with what was
 * filed; `ok` otherwise.
 */
export function organizeStepOutcome(code: number, manifestWritten: boolean, errors: readonly string[]): "ok" | "defer" | "exit" {
  if (code !== 0 && (!manifestWritten || errors.length === 0)) return "exit";
  return errors.length > 0 ? "defer" : "ok";
}
