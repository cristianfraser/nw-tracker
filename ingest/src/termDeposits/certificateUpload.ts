/**
 * A deposit certificate a person hands in through the app (contracts `depositCertificateUpload.ts`),
 * for a year the bank's site did not give the nightly session. It takes the night's own path: the same
 * parser, the folder and name the organizer files it under, the same send. A file that does not read
 * leaves nothing behind. One that reads is filed first and counts as obtained whatever the server
 * says of it: the nightly import sends it again until it is taken, as one the session fetched.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DepositCertificateUploadAnswer, IngestClient, TermDepositCertificateApplied } from "nw-tracker-contracts";
import { ingestClient } from "../serverApi.js";
import {
  appliedNotices,
  depositCertificatePayload,
  fileDepositCertificate,
  markDepositCertificateSent,
  otherRowsNotice,
  readDepositCertificates,
  recordCertificateYearUploaded,
  sendDepositCertificates,
} from "./santanderCertificate.js";

/** Within the server's wait for the answer. */
const READ_TIMEOUT_MS = 60_000;

/** Answered as a 400: the file is not a certificate that reads, and nothing was written. */
export class DepositCertificateRefused extends Error {
  readonly status = 400;
  readonly code = "certificate_not_read";
}

/** The uploaded file read, and its bytes as they are filed (decrypted when it was locked). */
function readUpload(content: Buffer) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nw-deposit-certificate-"));
  try {
    const file = path.join(dir, "certificate.pdf");
    fs.writeFileSync(file, content);
    const [certificate] = readDepositCertificates([file], { decrypt: true, timeoutMs: READ_TIMEOUT_MS });
    if (!certificate) throw new Error("the certificate parser answered nothing for the file");
    if (certificate.parse_status === "error") throw new DepositCertificateRefused(`The file was not imported: ${certificate.parse_error}`);
    return { ...depositCertificatePayload(certificate), fileName: certificate.file_name, bytes: fs.readFileSync(file) };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export async function uploadDepositCertificate(
  content: Buffer,
  // The server asked for this and is waiting: no connection retries.
  client: Pick<IngestClient, "send"> = ingestClient({ connectionRetryDelaysMs: [] })
): Promise<DepositCertificateUploadAnswer> {
  const { payload, otherRows, fileName, bytes } = readUpload(content);
  const file = fileDepositCertificate(fileName, bytes);
  recordCertificateYearUploaded(payload.year);
  const { outcomes } = await sendDepositCertificates([{ file, payload }], client);
  const [outcome] = outcomes;
  if (!outcome) throw new Error(`${fileName}: the send gave no outcome`);
  const filed = { year: payload.year, periods: payload.periods.length };
  if (outcome.kind === "conflict" || outcome.kind === "failed") return { status: "held", ...filed, reason: outcome.message };
  if (outcome.kind === "retry") return { status: "held", ...filed, reason: outcome.result.message ?? "the server asked for it again" };
  markDepositCertificateSent(file);
  if (outcome.result.status === "duplicate") return { status: "duplicate", ...filed };
  const applied = outcome.result.details as TermDepositCertificateApplied;
  const other = otherRowsNotice(file, otherRows);
  return { status: "applied", ...filed, rows_changed: applied.rows_changed, notices: [...(other ? [other] : []), ...appliedNotices(payload.year, applied)] };
}
