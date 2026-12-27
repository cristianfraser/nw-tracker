/**
 * Santander's yearly deposit certificates (DJ 1890) → `term_deposit.certificate`. The inbox organizer
 * files the PDFs; one the server has taken is written in the document ledger and not sent again. One
 * it refused, or that does not read, is not: it is sent again on every run and stands as a
 * `deposit-certificate-pending` notice until it is taken or its file is gone.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  INGEST_RUN_STEP_LINE_MAX,
  parsedTermDepositCertificatesSchema,
  termDepositCertificateKind,
  type ParsedTermDepositCertificate,
  type IngestClient,
  type TermDepositCertificateApplied,
  type TermDepositCertificatePayload,
} from "nw-tracker-contracts";
import { HOME_CURRENCY } from "nw-tracker-contracts/dto/apiConstants";
import { parseJsonWith } from "nw-tracker-contracts/formats/json";
import { isPdfFileName } from "nw-tracker-contracts/formats/pdfFileName";
import { hasDocument, recordDocument } from "../documentLedger.js";
import { sendEachItem, type ItemOutcome } from "../email/pendingSend.js";
import { ensureDir, resolveCfraserDir, writeFileAtomic } from "../paths.js";
import { ingestPython, pythonDir } from "../pythonEnv.js";

/** The name carries the payload's version: a certificate sent before the bank's real interest was read is sent once more. */
const LEDGER_KIND = "deposit-certificate-sent-v2";
/** The income years the bank's site answered for (`santander/siteTaxCertificates.ts`). */
export const SITE_YEAR_KIND = "site-deposit-certificate";
/** The income years whose certificate was imported and did not come from the site: a person handed it in. */
const UPLOADED_KIND = "uploaded-deposit-certificate";
/** The certificate's codes for a term deposit (one per brand the bank had); the others are savings accounts, bonds and the like. */
const DEPOSIT_ORIGINS = new Set(["03", "06", "07"]);

const certificatesDir = (): string => path.join(resolveCfraserDir(), "certificados-depositos-a-plazo");

/** The filed certificates still to be sent (`all`: every one), oldest year first. */
export function depositCertificatesToSend(all = false): string[] {
  const dir = certificatesDir();
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((name) => isPdfFileName(name) && (all || !hasDocument("santander", LEDGER_KIND, name)))
    .toSorted()
    .map((name) => path.join(dir, name));
}

/** File a certificate under the name its parser gives it, as the inbox organizer does: one already there stays. Returns its path. */
export function fileDepositCertificate(name: string, content: Buffer): string {
  const file = path.join(ensureDir(certificatesDir()), name);
  if (!fs.existsSync(file)) writeFileAtomic(file, content);
  return file;
}

export const recordCertificateYearUploaded = (year: number): void => recordDocument("santander", UPLOADED_KIND, String(year));
export const certificateYearUploaded = (year: number): boolean => hasDocument("santander", UPLOADED_KIND, String(year));

/**
 * The server has the certificate: its file is not sent again, and its year is obtained. The year only counts from here,
 * by whichever import took it: the night's, when the one of the upload did not.
 */
export function recordCertificateImported(file: string, year: number): void {
  if (!hasDocument("santander", SITE_YEAR_KIND, String(year))) recordCertificateYearUploaded(year);
  recordDocument("santander", LEDGER_KIND, path.basename(file));
}

/** One `deposit-certificate-pending` notice per certificate not taken, keyed by a hash of its file name. */
export function pendingCertificateNotices(pending: readonly { file: string; reason: string }[]): { subject: string; text: string }[] {
  return pending.map(({ file, reason }) => ({
    subject: createHash("sha256").update(path.basename(file)).digest("hex").slice(0, 32),
    text: `${path.basename(file)} is not imported: ${reason}. It is tried again on every run; delete it from ${path.basename(certificatesDir())}/ to leave it out.`.slice(0, INGEST_RUN_STEP_LINE_MAX),
  }));
}

/** Read with the Python parser, one entry per file. `decrypt` unlocks an encrypted file in place first. */
export function readDepositCertificates(files: readonly string[], opts: { decrypt?: boolean; timeoutMs?: number } = {}): ParsedTermDepositCertificate[] {
  const args = [path.join(pythonDir(), "term_deposit_certificate.py"), ...(opts.decrypt ? ["--decrypt"] : []), ...files];
  const r = spawnSync(ingestPython(), args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, timeout: opts.timeoutMs });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`term_deposit_certificate.py exited ${r.status}: ${r.stderr.trim().split("\n").at(-1) ?? ""}`);
  return parseJsonWith(parsedTermDepositCertificatesSchema, r.stdout, "deposit certificates").certificates;
}

/** The payload, and how many of the certificate's rows are of something else than a term deposit. */
export function depositCertificatePayload(c: Extract<ParsedTermDepositCertificate, { parse_status: "ok" }>): { payload: TermDepositCertificatePayload; otherRows: number } {
  const deposits = c.rows.filter((r) => DEPOSIT_ORIGINS.has(r.origin));
  const { real_positive, real_negative, adjusted_positive, adjusted_negative } = c.totals;
  const payload = termDepositCertificateKind.payload.parse({
    bank: "santander",
    year: c.year,
    certificate_number: c.number,
    periods: deposits.map((r) => ({
      deposit_number: r.document_number,
      currency: r.currency,
      start_on: r.start_on,
      end_on: r.end_on,
      principal: r.principal,
      payout: r.payout,
      real_interest: r.real_interest,
      origin: r.origin,
    })),
    // Every row of the table is in pesos (the parser reads no other).
    totals: { currency: HOME_CURRENCY, real_positive, real_negative, adjusted_positive, adjusted_negative },
    other_rows: c.rows.length - deposits.length,
  });
  return { payload, otherRows: payload.other_rows };
}

type CertificateToSend = { file: string; payload: TermDepositCertificatePayload };

/** Send each certificate alone, under the ref that names it: one the server has, however it came, answers `duplicate`. */
export async function sendDepositCertificates<T extends CertificateToSend>(
  certificates: readonly T[],
  client: Pick<IngestClient, "send">,
  opts: { dryRun?: boolean } = {}
): Promise<{ outcomes: ItemOutcome<T>[] }> {
  return sendEachItem(certificates, ({ file, payload }) =>
    client.send(
      termDepositCertificateKind,
      payload,
      { channel: "file", ref: `${payload.bank}-1890-${payload.year}-${payload.certificate_number}-v${termDepositCertificateKind.schema_version}`, label: path.basename(file) },
      { dryRun: opts.dryRun ?? false }
    )
  );
}

/** Rows of the certificate that are of something else than a term deposit; null when there is none. */
export function otherRowsNotice(file: string, otherRows: number): string | null {
  return otherRows > 0 ? `${path.basename(file)}: ${otherRows} row(s) are no term deposit and were not imported` : null;
}

/** What an applied certificate leaves for a person to look at. */
export function appliedNotices(year: number, a: TermDepositCertificateApplied): string[] {
  const notices = a.added_before.map(
    (d) =>
      `deposit ${d.deposit_number}: its periods from ${d.from} to ${d.to} were added, ${d.paid_on ? `paid by the checking debit of ${d.paid_on}` : "with no checking debit on file (opening balance)"}`
  );
  for (const d of a.open_differences) {
    notices.push(`deposit ${d.deposit_number}: renewed on ${d.on} for ${d.principal}, not for the ${d.payout} it had reached, and no checking line of the difference is on file: booked as stated`);
  }
  if (a.interest_check?.status === "differs") notices.push(`${year}: the bank interest does not agree — ${a.interest_check.differences.join("; ")}`);
  const missing = a.interest_check ? a.interest_check.informants - a.interest_check.payers : 0;
  if (missing > 0) notices.push(`${year}: the SII counts ${missing} more informant(s) of bank interest than the app has`);
  if (a.only_in_receipts.length > 0) notices.push(`the certificate of ${year} does not list deposit(s) ${a.only_in_receipts.join(", ")}, which the bank's mails say ended that year`);
  return notices;
}
