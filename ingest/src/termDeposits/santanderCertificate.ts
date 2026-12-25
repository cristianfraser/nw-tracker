/**
 * Santander's yearly deposit certificates (DJ 1890) → `term_deposit.certificate`. The inbox organizer
 * files the PDFs; one the server has taken is written in the document ledger and not sent again. One
 * it refused, or that does not read, is not: it is sent, and fails the step, on every run until it is settled.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  parsedTermDepositCertificatesSchema,
  termDepositCertificateKind,
  type ParsedTermDepositCertificate,
  type TermDepositCertificatePayload,
} from "nw-tracker-contracts";
import { parseJsonWith } from "nw-tracker-contracts/formats/json";
import { isPdfFileName } from "nw-tracker-contracts/formats/pdfFileName";
import { hasDocument, recordDocument } from "../documentLedger.js";
import { resolveCfraserDir } from "../paths.js";
import { ingestPython, pythonDir } from "../pythonEnv.js";

const LEDGER_KIND = "deposit-certificate-sent";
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
    })),
  });
  return { payload, otherRows: c.rows.length - deposits.length };
}
