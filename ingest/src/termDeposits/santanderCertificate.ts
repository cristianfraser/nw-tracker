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
  type TermDepositCertificatePayload,
} from "nw-tracker-contracts";
import { HOME_CURRENCY } from "nw-tracker-contracts/dto/apiConstants";
import { parseJsonWith } from "nw-tracker-contracts/formats/json";
import { isPdfFileName } from "nw-tracker-contracts/formats/pdfFileName";
import { hasDocument, recordDocument } from "../documentLedger.js";
import { resolveCfraserDir } from "../paths.js";
import { ingestPython, pythonDir } from "../pythonEnv.js";

/** The name carries the payload's version: a certificate sent before the bank's real interest was read is sent once more. */
const LEDGER_KIND = "deposit-certificate-sent-v2";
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

export const markDepositCertificateSent = (file: string): void => recordDocument("santander", LEDGER_KIND, path.basename(file));

/** One `deposit-certificate-pending` notice per certificate not taken, keyed by a hash of its file name. */
export function pendingCertificateNotices(pending: readonly { file: string; reason: string }[]): { subject: string; text: string }[] {
  return pending.map(({ file, reason }) => ({
    subject: createHash("sha256").update(path.basename(file)).digest("hex").slice(0, 32),
    text: `${path.basename(file)} is not imported: ${reason}. It is tried again on every run; delete it from ${path.basename(certificatesDir())}/ to leave it out.`.slice(0, INGEST_RUN_STEP_LINE_MAX),
  }));
}

/** Read with the Python parser, one entry per file. */
export function readDepositCertificates(files: readonly string[]): ParsedTermDepositCertificate[] {
  const r = spawnSync(ingestPython(), [path.join(pythonDir(), "term_deposit_certificate.py"), ...files], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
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
