/**
 * A payslip handed in: uploaded in the app, dropped in the inbox, or typed. One that is read whole, understood and
 * this person's is sent to the server and filed; any other waits as a draft with what does not hold, and the person's
 * form answers it (contracts `payslipUpload.ts`). Nothing is filed as booked before the server took it.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  employmentPayslipsKind,
  payslipFormSchema,
  type ClPayslip,
  type EmploymentPayslipsApplyDetails,
  type IngestClient,
  type PayslipConfirm,
  type PayslipDraft,
  type PayslipProblem,
  type PayslipProblemCode,
  type PayslipRefusal,
  type PayslipUploadAnswer,
  type PayslipUploadRequest,
} from "nw-tracker-contracts";
import { rutDigitsWithoutVerifier } from "nw-tracker-contracts/formats/identifiers";
import { decryptPdfWithAny, PdfDecryptError } from "../pdfDecrypt.js";
import { ingestClient } from "../serverApi.js";
import { loadSetupConfig } from "../setup/setupConfig.js";
import {
  documentPath,
  filedPayslips,
  filePayslip,
  isReplaceable,
  keepPayslipAnswers,
  loadPayslipAnswers,
  newDocument,
  sameMonthPayslips,
  sha256,
  stageWaitingPayslip,
  TYPED_SUFFIX,
  waitingPayslipFiles,
  type FiledPayslip,
} from "./payslipFiles.js";
import { draftFormOf, formFaults, payslipOfForm, readingProblems, whosePayslip, type DraftForm, type PayslipAnswers } from "./payslipJudge.js";
import { readPayslipPdfs, type PayslipReading } from "./payslipReading.js";
import { parsedRowOf, payslipFromParsedRow, type HeldPayslip, type ParsedPayrollRow } from "./payslips.js";

type Client = Pick<IngestClient, "send">;
/** The version kept with a payslip no parser read. */
const FORM_VERSION = "form-1";

/** Answered as a 400: nothing was booked or kept. */
export class PayslipRefused extends Error {
  readonly status = 400;
  constructor(
    readonly code: PayslipRefusal["error"],
    message: string
  ) {
    super(message);
  }
}

const patient = (): Client => ingestClient({ connectionRetryDelaysMs: [] });
const ownerRut = (answers: PayslipAnswers): string | undefined => loadSetupConfig()?.rut ?? answers.worker_rut;

let turn: Promise<unknown> = Promise.resolve();
/** Two payslips handed in together are judged one after the other: each is held to those on file. */
export function oneAtATime<T>(work: () => Promise<T>): Promise<T> {
  const mine = turn.then(work, work);
  turn = mine.catch(() => undefined);
  return mine;
}

// -- Opening a file -----------------------------------------------------------------------------------

/** The passwords employers put on a payslip: the RUT's last four digits, its digits, its first four, its last six. */
function usualPasswords(owner: string | undefined): { form: string; password: string }[] {
  if (owner === undefined) return [];
  const digits = rutDigitsWithoutVerifier(owner);
  return [
    { form: "last four", password: digits.slice(-4) },
    { form: "digits", password: digits },
    { form: "digits and verifier", password: owner.replace(/[^\dkK]/g, "") },
    { form: "first four", password: digits.slice(0, 4) },
    { form: "last six", password: digits.slice(-6) },
  ];
}

/** The PDF without its lock and its reading, or what is missing to open it. */
function openPdf(content: Buffer, given: string | undefined, owner: string | undefined): { bytes: Buffer; reading: PayslipReading } | "password" {
  if (!content.subarray(0, 1024).includes("%PDF-")) throw new PayslipRefused("not_a_pdf", "The file is not a PDF");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nw-payslip-"));
  try {
    const file = path.join(dir, "payslip.pdf");
    fs.writeFileSync(file, content, { mode: 0o600 });
    if (content.includes("/Encrypt")) {
      const open = path.join(dir, "open.pdf");
      try {
        decryptPdfWithAny(file, open, [{ form: "none", password: "" }, ...(given ? [{ form: "given", password: given }] : []), ...usualPasswords(owner)]);
      } catch (err) {
        if (err instanceof PdfDecryptError && err.wrongPassword) return "password";
        throw err;
      }
      fs.renameSync(open, file);
    }
    const [reading] = readPayslipPdfs([file]);
    if (!reading) throw new Error("the payslip reader answered nothing for the file");
    if ("error" in reading) throw new PayslipRefused("not_a_pdf", "The PDF could not be opened: it may be damaged");
    return { bytes: fs.readFileSync(file), reading };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// -- Judging it ---------------------------------------------------------------------------------------

type Judged = { form: DraftForm; problems: PayslipProblem[]; same: FiledPayslip | null };

const figures = (l: { side: string; amount: number }) => `${l.side} ${l.amount}`;
/** The same figures line by line, whatever each is called. */
const sameFigures = (form: DraftForm, { row }: FiledPayslip): boolean =>
  form.net_pay === row.liquido_clp && form.lines.map(figures).sort().join() === (row.lines ?? []).map(figures).sort().join();

function judge(reading: PayslipReading, answers: PayslipAnswers, filed: readonly FiledPayslip[], monthOfName: string | null = null): Judged {
  const read = draftFormOf(reading, answers);
  // The name a source filed it under is its month; one that prints another is asked about.
  const form = monthOfName === null ? read : { ...read, period_month: read.period_month === null || read.period_month === monthOfName ? monthOfName : null };
  const owner = whosePayslip(reading.columns, ownerRut(answers));
  const problems = [...readingProblems(reading, form), ...(owner === "unsaid" ? [{ code: "whose" as const, items: [] }] : owner === "another" ? [{ code: "another_person" as const, items: [] }] : [])];
  const whole = payslipFormSchema.safeParse(form);
  const month = whole.success ? sameMonthPayslips(whole.data, filed) : [];
  const same = month.find((f) => sameFigures(form, f)) ?? month.at(-1) ?? null;
  return { form, problems, same };
}

const sameMonthOf = (same: FiledPayslip): NonNullable<PayslipDraft["same_month"]> => ({ document: same.document, net_pay: same.row.liquido_clp, replaceable: isReplaceable(same) });

const draftOf = (id: string | null, discardable: boolean, reading: PayslipReading | null, { form, problems, same }: Judged): PayslipDraft => ({
  id,
  discardable,
  form,
  not_counted: reading && !reading.known ? reading.columns.not_counted : [],
  problems: same && !problems.some((p) => p.code === "same_month") ? [...problems, { code: "same_month", items: [] }] : problems,
  same_month: same ? sameMonthOf(same) : null,
});

/** The payslip of a reading with no problem, and the row kept as its reading: the known layout's own when it has one. */
function payslipOfReading(reading: PayslipReading, form: DraftForm, document: string): { payslip: ClPayslip; row: ParsedPayrollRow } {
  if (reading.known) {
    const row = { ...reading.known, source_pdf: document };
    return { payslip: payslipFromParsedRow(row), row };
  }
  const { uf, utm, total_not_taxable } = reading.columns;
  const payslip = payslipOfForm(payslipFormSchema.parse(form), { document, entry: "read", uf, utm, notTaxablePrinted: total_not_taxable });
  return { payslip: { ...payslip, first_reading: true }, row: parsedRowOf(payslip) };
}

// -- Booking it ---------------------------------------------------------------------------------------

type Booked = Extract<PayslipUploadAnswer, { status: "booked" }>;

/** Sends one payslip and files it once taken; the server's reason when it was not. */
async function book(client: Client, payslip: ClPayslip, pdf: Buffer | null, version: string, row = parsedRowOf(payslip)): Promise<Booked | { refused: PayslipProblem[] }> {
  const result = await client.send(employmentPayslipsKind, { parser_version: version, payslips: [payslip] }, { channel: "manual", ref: payslip.document });
  const details = result.details as EmploymentPayslipsApplyDetails | undefined;
  const refused = details?.refused?.find((r) => r.document === payslip.document);
  if (refused) return { refused: refused.doubts ?? [{ code: "refused", items: [refused.reason] }] };
  filePayslip(payslip, pdf, version, row);
  return {
    status: "booked",
    period_month: payslip.period_month,
    employer_name: payslip.employer.name,
    net_pay: payslip.net_pay,
    movement_id: details?.links.find((l) => l.document === payslip.document)?.movement_id ?? null,
  };
}

const duplicateOf = ({ row }: FiledPayslip): PayslipUploadAnswer => ({ status: "duplicate", period_month: row.period_month, employer_name: row.employer_name, net_pay: row.liquido_clp });

/** An uploaded PDF: booked, already on file, or a draft for the person. */
export async function uploadPayslip({ content_base64, password }: PayslipUploadRequest, client: Client = patient()): Promise<PayslipUploadAnswer> {
  const answers = loadPayslipAnswers();
  const opened = openPdf(Buffer.from(content_base64, "base64"), password || undefined, ownerRut(answers));
  if (opened === "password") return { status: "password", wrong: Boolean(password) };
  const { bytes, reading } = opened;
  const scan = reading.columns.problems.includes("no_text");
  if (!reading.columns.is_payslip && !scan) throw new PayslipRefused("not_a_payslip", "The PDF does not look like a Chilean payslip (liquidación de sueldo or finiquito)");
  const { filed } = filedPayslips();
  const sha = sha256(bytes);
  const there = filed.find((f) => f.sha === sha);
  if (there) return duplicateOf(there);
  const judged = judge(reading, answers, filed);
  if (judged.problems.some((p) => p.code === "another_person")) {
    throw new PayslipRefused("another_person", "The payslip is another person's: the worker's RUT it prints is not yours. Nothing was kept.");
  }
  if (judged.same && sameFigures(judged.form, judged.same)) return duplicateOf(judged.same);
  if (judged.problems.length === 0 && judged.same === null) {
    const document = newDocument(payslipFormSchema.parse(judged.form), { typed: false, ownLayout: reading.known?.format === "buk" });
    const { payslip, row } = payslipOfReading(reading, judged.form, document);
    const booked = await book(client, payslip, bytes, reading.version, row);
    if (!("refused" in booked)) return booked;
    judged.problems.push(...booked.refused);
  }
  return { status: "review", draft: draftOf(waitingId(stageWaitingPayslip(bytes)), true, reading, judged) };
}

// -- The ones that wait -------------------------------------------------------------------------------

const waitingId = (file: string): string => `waiting:${path.basename(file)}`;
const filedId = (document: string): string => `filed:${document}`;
const monthOfName = (document: string): string | null => /(\d{4}-(?:0[1-9]|1[0-2]))[^/]*$/.exec(document)?.[1] ?? null;

type Waiting = { id: string; file: string; /** Its place on file, for one a source filed. */ document: string | null };

const waitingPayslips = (unread: readonly string[]): Waiting[] => [
  ...waitingPayslipFiles().map((file) => ({ id: waitingId(file), file, document: null })),
  ...unread.map((document) => ({ id: filedId(document), file: documentPath(document), document })),
];

const EMPTY_FORM: DraftForm = { period_month: null, employer_name: null, employer_rut: null, kind: "salary", pension_fund: null, health_provider: null, taxable_base: null, total_earnings: null, total_deductions: null, net_pay: null, lines: [] };

export type JudgedFile = Waiting & { reading: PayslipReading | null; judged: Judged };

/** Every payslip that is not booked, read again with what the person has answered since. */
export function judgeWaitingPayslips(): JudgedFile[] {
  const { filed, unread } = filedPayslips();
  const answers = loadPayslipAnswers();
  const waiting = waitingPayslips(unread);
  const readings = readPayslipPdfs(waiting.map((w) => w.file));
  return waiting.map((w, i) => {
    const reading = readings[i]!;
    const month = w.document === null ? null : monthOfName(w.document);
    return "error" in reading
      ? { ...w, reading: null, judged: { form: { ...EMPTY_FORM, period_month: month }, problems: [{ code: "no_text", items: [] }], same: null } }
      : { ...w, reading, judged: judge(reading, answers, filed, month) };
  });
}

export const listWaitingPayslips = (): PayslipDraft[] =>
  judgeWaitingPayslips().map(({ id, document, reading, judged }) => draftOf(id, document === null, reading, judged));

/** The ones a source filed that read whole now, each with the reading to keep once the server takes it. */
export function readyPayslips(judged: readonly JudgedFile[]): { payslip: ClPayslip; keep: () => void }[] {
  return judged.flatMap(({ document, reading, judged: j }) => {
    if (document === null || reading === null || j.problems.length > 0 || j.same !== null) return [];
    const { payslip, row } = payslipOfReading(reading, j.form, document);
    return [{ payslip, keep: () => filePayslip(payslip, null, reading.version, row) }];
  });
}

const SAID: Record<PayslipProblemCode, string> = {
  no_text: "a scan: the app reads no image",
  no_lines: "no line was read",
  sums: "its lines do not add up",
  ambiguous: "two readings of it add up",
  unread_amount: "an amount was not understood",
  mixed_numbers: "its amounts are written in two ways",
  no_net: "no net pay was read",
  several_nets: "it prints several net pays",
  several_payslips: "its PDF holds more than one payslip",
  few_totals: "it prints no totals to check its lines with",
  no_period: "its month is not clear",
  no_employer: "its employer is not clear",
  no_pension_fund: "its AFP is not clear",
  unknown_lines: "it has lines the app does not know",
  taxable_base: "its taxable base does not fit",
  odd_amounts: "an amount is unlike what the law gives",
  income_tax: "its income tax is not what the month's table gives",
  whose: "it does not say it is yours",
  another_person: "it prints another person's RUT",
  same_month: "the month has another payslip of this employer",
  refused: "the server did not take it",
};

/** The ones a person has to look at, as the import reports them. */
export const waitingForReview = (judged: readonly JudgedFile[]): HeldPayslip[] =>
  judged
    .map(({ file, document, judged: j }) => ({ document: document ?? `payslips-waiting/${path.basename(file)}`, handedIn: document === null, codes: [...j.problems.map((p) => p.code), ...(j.same ? (["same_month"] as const) : [])] }))
    .filter((w) => w.handedIn || w.codes.length > 0)
    .map(({ document, codes }) => ({ document, code: "review", reason: codes.map((c) => SAID[c]).join("; ") || "it waits for your word" }));

export function discardWaitingPayslip(id: string): void {
  const file = waitingPayslipFiles().find((f) => waitingId(f) === id);
  if (!file) throw new PayslipRefused("draft_gone", "The payslip no longer waits");
  fs.rmSync(file);
}

/** The person's form: a draft's answer, or a payslip typed with no PDF. Booked only when its sums hold. */
export async function confirmPayslip({ id, form, same_month }: PayslipConfirm, client: Client = patient()): Promise<PayslipUploadAnswer> {
  const { filed, unread } = filedPayslips();
  const waiting = id === null ? null : waitingPayslips(unread).find((w) => w.id === id);
  if (waiting === undefined) throw new PayslipRefused("draft_gone", "The payslip no longer waits: it was booked or left out");
  const answers = loadPayslipAnswers();
  const pdf = waiting ? fs.readFileSync(waiting.file) : null;
  const [read] = waiting ? readPayslipPdfs([waiting.file]) : [];
  const reading = read && !("error" in read) ? read : null;
  const owner = ownerRut(answers);
  if (reading && whosePayslip(reading.columns, owner) === "another") throw new PayslipRefused("another_person", "The payslip is another person's: the worker's RUT it prints is not yours");

  const conflicts = sameMonthPayslips(form, filed);
  const same = conflicts.at(-1) ?? null;
  const replaced = same && same_month === "replace" && isReplaceable(same) && !waiting?.document ? same : null;
  const problems = formFaults(form);
  const back = (more: PayslipProblem[]): PayslipUploadAnswer => ({ status: "review", draft: draftOf(id, waiting?.document === null, reading, { form, problems: [...problems, ...more], same }) });
  if (problems.length > 0) return back([]);
  if (same && !replaced && same_month !== "add") return back([]);

  const document = waiting?.document ?? replaced?.document ?? newDocument(form, { typed: waiting === null, ownLayout: reading?.known?.format === "buk" });
  const indices = reading ? { uf: reading.columns.uf, utm: reading.columns.utm, notTaxablePrinted: reading.columns.total_not_taxable } : {};
  const payslip = payslipOfForm(form, { document, entry: waiting === null && document.endsWith(TYPED_SUFFIX) ? "typed" : "confirmed", ...indices });
  const booked = await book(client, payslip, pdf, reading?.version ?? FORM_VERSION);
  if ("refused" in booked) return back(booked.refused);
  keepPayslipAnswers(form, payslip.lines, owner === undefined ? (reading?.columns.worker_rut ?? null) : null);
  if (waiting && waiting.document === null) fs.rmSync(waiting.file, { force: true });
  return booked;
}

// -- The inbox ----------------------------------------------------------------------------------------

/** The PDFs of a folder that are payslips, taken in as an upload is and removed; any other stays for the organizer. */
export async function takeInboxPayslips(dir: string, client: Client): Promise<{ file: string; status: PayslipUploadAnswer["status"] }[]> {
  if (!fs.existsSync(dir)) return [];
  const files = fs.readdirSync(dir).filter((n) => /\.pdf$/i.test(n) && !n.startsWith(".")).map((n) => path.join(dir, n));
  const readings = readPayslipPdfs(files);
  const taken: { file: string; status: PayslipUploadAnswer["status"] }[] = [];
  for (const [i, file] of files.entries()) {
    const reading = readings[i]!;
    // A scan or a locked file does not say what it is: the organizer names it.
    if ("error" in reading || !reading.columns.is_payslip) continue;
    try {
      const { status } = await uploadPayslip({ content_base64: fs.readFileSync(file).toString("base64") }, client);
      if (status === "password") continue;
      fs.rmSync(file);
      taken.push({ file: path.basename(file), status });
    } catch (err) {
      if (!(err instanceof PayslipRefused)) throw err;
    }
  }
  return taken;
}
