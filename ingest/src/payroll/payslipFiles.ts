/**
 * Where the payslips a person hands in are kept, all of it theirs alone (0600 in folders 0700):
 *
 *   payslips-waiting/<YYYY-MM-DD>-<sha>.pdf              a PDF that waits for the person (the day it came)
 *   liquidaciones/<YYYY>/<YYYY-MM>-<employer>.pdf         one that is booked, its reading in
 *   payroll-parsing-output/per-pdf/<sha>.json             the payslip as read or as the person corrected it
 *   liquidaciones/<YYYY>/<YYYY-MM>-<employer>.typed.json  one typed with no PDF
 *   liquidaciones/<YYYY>/kept/                            what a corrected payslip replaced
 *   payslip-answers.json                                  what the person said a label is, by employer
 *
 * The nightly parse and import read them again with every other payslip, and a document replay takes them in whole.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { CL_PAYSLIP_LINE_KINDS, parsedPayrollRowSchema, type ClPayslip, type PayslipForm } from "nw-tracker-contracts";
import { chileDayOf } from "nw-tracker-contracts/formats/dates";
import { parseJsonWith } from "nw-tracker-contracts/formats/json";
import { z } from "zod";
import { hasPayslipCopy, liquidacionesDir, payslipFile, PAYSLIP_COPIES_DIRNAME } from "../buk/payslipCopies.js";
import { createAnswerFile, resolveCfraserDir, writeFileAtomic } from "../paths.js";
import { employerKey, labelKey, sameEmployer, type PayslipAnswers } from "./payslipJudge.js";
import { parsedRowOf, type ParsedPayrollRow } from "./payslips.js";

export const TYPED_SUFFIX = ".typed.json";
const KEPT_DIRNAME = "kept";

export const sha256 = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");
export const documentPath = (document: string): string => path.join(resolveCfraserDir(), document);
const documentOf = (file: string): string => path.relative(resolveCfraserDir(), file);
const readingFile = (sha: string): string => path.join(resolveCfraserDir(), "payroll-parsing-output", "per-pdf", `${sha}.json`);

// -- What the person answered -------------------------------------------------------------------------

const answersFile = () => path.join(resolveCfraserDir(), "payslip-answers.json");

const answersSchema = z
  .object({
    version: z.literal(1),
    /** Whose payslips these are, where the setup names nobody. */
    worker_rut: z.string().optional(),
    labels: z.array(z.object({ employer: z.string(), side: z.enum(["haber", "descuento"]), label: z.string(), kind: z.enum(CL_PAYSLIP_LINE_KINDS) }).strict()),
  })
  .strict();

export function loadPayslipAnswers(): PayslipAnswers {
  const file = answersFile();
  return fs.existsSync(file) ? parseJsonWith(answersSchema, fs.readFileSync(file, "utf8"), file) : { labels: [] };
}

/** Keeps what a confirmed form says about its labels (`stated`: the lines the table alone would read otherwise) and whose it is. */
export function keepPayslipAnswers(form: PayslipForm, stated: readonly { side: "haber" | "descuento"; label: string; kind?: (typeof CL_PAYSLIP_LINE_KINDS)[number] }[], workerRut: string | null): void {
  const before = loadPayslipAnswers();
  const employer = employerKey(form);
  const said = stated.flatMap((l) => (l.kind === undefined ? [] : [{ employer, side: l.side, label: labelKey(l.label), kind: l.kind }]));
  const same = (a: { employer: string; side: string; label: string }) => (b: { employer: string; side: string; label: string }) => a.employer === b.employer && a.side === b.side && a.label === b.label;
  // A label of this form the table reads right needs no answer: an earlier one is taken back.
  const ofForm = form.lines.map((l) => ({ employer, side: l.side, label: labelKey(l.label) }));
  const labels = [...before.labels.filter((a) => !ofForm.some(same(a))), ...said.filter((a, i) => said.findIndex(same(a)) === i)];
  const worker_rut = workerRut ?? before.worker_rut;
  const after = { version: 1, ...(worker_rut === undefined ? {} : { worker_rut }), labels };
  if (JSON.stringify(after) !== JSON.stringify({ version: 1, ...before })) writeFileAtomic(answersFile(), `${JSON.stringify(after, null, 2)}\n`, 0o600);
}

// -- The payslips on file -----------------------------------------------------------------------------

const storedReadingSchema = z.looseObject({ source_pdf: z.string(), pdf_sha256: z.string(), parsed: parsedPayrollRowSchema });
const typedSchema = z.looseObject({ parsed: parsedPayrollRowSchema });

const filesBelow = (dir: string): string[] =>
  fs.existsSync(dir) ? fs.readdirSync(dir, { recursive: true, withFileTypes: true }).flatMap((e) => (e.isFile() && !e.name.startsWith(".") ? [path.join(e.parentPath, e.name)] : [])).sort() : [];

const isAside = (file: string): boolean => path.relative(liquidacionesDir(), path.dirname(file)).split(path.sep).some((d) => d === KEPT_DIRNAME || d === PAYSLIP_COPIES_DIRNAME);

/** The PDFs and typed payslips the parser reads. */
export const payslipFilesOnDisk = (): string[] => filesBelow(liquidacionesDir()).filter((f) => !isAside(f) && (/\.pdf$/i.test(f) || f.endsWith(TYPED_SUFFIX)));

export type FiledPayslip = { document: string; sha: string | null; row: ParsedPayrollRow };

/** Every payslip on file with its reading; `unread`: the PDFs that have none. */
export function filedPayslips(): { filed: FiledPayslip[]; unread: string[] } {
  const filed: FiledPayslip[] = [];
  const unread: string[] = [];
  for (const file of payslipFilesOnDisk()) {
    const document = documentOf(file);
    const bytes = fs.readFileSync(file);
    if (file.endsWith(TYPED_SUFFIX)) {
      filed.push({ document, sha: null, row: parseJsonWith(typedSchema, bytes.toString("utf8"), file).parsed });
      continue;
    }
    const sha = sha256(bytes);
    const stored = readingFile(sha);
    const reading = fs.existsSync(stored) ? parseJsonWith(storedReadingSchema, fs.readFileSync(stored, "utf8"), stored) : null;
    if (reading?.source_pdf === document) filed.push({ document, sha, row: reading.parsed });
    else unread.push(document);
  }
  return { filed, unread };
}

/** The other payslips of a form's month and kind that its employer paid; with a RUT missing, also one that paid the same: a person may name the employer otherwise. */
export const sameMonthPayslips = (form: Pick<PayslipForm, "period_month" | "employer_name" | "employer_rut" | "kind" | "net_pay">, filed: readonly FiledPayslip[]): FiledPayslip[] =>
  filed.filter(({ row }) => row.period_month === form.period_month && (row.earning_type ?? "salary") === form.kind && (sameEmployer(row, form) || (!(row.employer_rut && form.employer_rut) && row.liquido_clp === form.net_pay)));

/** A month two sources bring is held to both copies: correcting one here would only make the other differ. */
export const isReplaceable = ({ document, row }: FiledPayslip): boolean =>
  document !== documentOf(payslipFile(row.period_month)) || !(hasPayslipCopy(row.period_month, "mail") || hasPayslipCopy(row.period_month, "portal"));

const slug = (name: string): string =>
  name.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40).replace(/-$/, "") || "empleador";

/** A free place for a new payslip. A layout with a source of its own takes the source's place, so its later copy is compared with it. */
export function newDocument(form: Pick<PayslipForm, "period_month" | "employer_name" | "kind">, { typed, ownLayout }: { typed: boolean; ownLayout: boolean }): string {
  const month = payslipFile(form.period_month);
  if (ownLayout && !typed && !fs.existsSync(month)) return documentOf(month);
  const stem = path.join(path.dirname(month), `${form.period_month}-${slug(form.employer_name)}${form.kind === "severance" ? "-finiquito" : ""}`);
  for (let n = 1; ; n++) {
    const at = `${stem}${n === 1 ? "" : `-${n}`}`;
    if (!fs.existsSync(`${at}.pdf`) && !fs.existsSync(`${at}${TYPED_SUFFIX}`)) return documentOf(`${at}${typed ? TYPED_SUFFIX : ".pdf"}`);
  }
}

function keepAside(file: string): void {
  const name = path.basename(file);
  const bytes = fs.readFileSync(file);
  const sha = sha256(bytes);
  const typed = name.endsWith(TYPED_SUFFIX);
  const stem = path.join(path.dirname(file), KEPT_DIRNAME, `${name.replace(/(\.typed\.json|\.pdf)$/i, "")}.${sha.slice(0, 8)}`);
  if (!fs.existsSync(`${stem}${typed ? TYPED_SUFFIX : ".pdf"}`)) createAnswerFile(`${stem}${typed ? TYPED_SUFFIX : ".pdf"}`, bytes);
  // Its reading goes with it: a stored reading is of a payslip on file.
  if (!typed && fs.existsSync(readingFile(sha))) fs.renameSync(readingFile(sha), `${stem}.json`);
  fs.rmSync(file);
}

/** Writes a booked payslip under `payslip.document`: its reading, and its PDF when there is one. What was there is kept aside. */
export function filePayslip(payslip: ClPayslip, pdf: Buffer | null, version: string, row: ParsedPayrollRow = parsedRowOf(payslip)): void {
  const file = documentPath(payslip.document);
  const typed = file.endsWith(TYPED_SUFFIX);
  const onFile = fs.existsSync(file) ? fs.readFileSync(file) : null;
  if (typed) {
    if (onFile) keepAside(file);
    createAnswerFile(file, `${JSON.stringify({ version: 1, parsed: row }, null, 2)}\n`);
    // The PDF of a payslip first typed: the document stays the typed one, the PDF is beside it.
    if (pdf) {
      const beside = path.join(path.dirname(file), KEPT_DIRNAME, `${path.basename(file, TYPED_SUFFIX)}.${sha256(pdf).slice(0, 8)}.pdf`);
      if (!fs.existsSync(beside)) createAnswerFile(beside, pdf);
    }
    return;
  }
  if (pdf && (onFile === null || !onFile.equals(pdf))) {
    if (onFile) keepAside(file);
    createAnswerFile(file, pdf);
  }
  const bytes = pdf ?? onFile;
  if (bytes === null) throw new Error(`${payslip.document}: no PDF to file`);
  const sha = sha256(bytes);
  storeReading(sha, version, row);
}

/** A PDF's reading, as the parser stores one (`write_cache`): from here on the payslip is what it says. */
function storeReading(sha: string, version: string, row: ParsedPayrollRow): void {
  const file = readingFile(sha);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileAtomic(file, JSON.stringify({ parser_version: version, source_pdf: row.source_pdf, pdf_sha256: sha, parsed: row }, null, 2), 0o600);
}

// -- The ones that wait -------------------------------------------------------------------------------

const waitingDir = () => path.join(resolveCfraserDir(), "payslips-waiting");

export const waitingPayslipFiles = (): string[] => filesBelow(waitingDir()).filter((f) => /\.pdf$/i.test(f));

export function stageWaitingPayslip(pdf: Buffer, now = new Date()): string {
  const sha = sha256(pdf);
  const there = waitingPayslipFiles().find((f) => sha256(fs.readFileSync(f)) === sha);
  if (there) return there;
  const file = path.join(waitingDir(), `${chileDayOf(now)}-${sha.slice(0, 16)}.pdf`);
  createAnswerFile(file, pdf);
  return file;
}
