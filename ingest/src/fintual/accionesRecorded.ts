/**
 * Which Fintual «Acciones» documents the server has fully recorded, so `import:fintual-acciones
 * --apply` sends only new or changed ones (each send costs seconds server-side, and the nine
 * documents on file used to be sent again every night for nothing).
 *
 * `cfraser/fintual-acciones/.recorded.json`: per document, keyed by the PDF's sha256, the sha256 of
 * the payload it was read into and when the server answered for it with every dividend recorded (no
 * conflict, nothing waiting, no history gap). A document is skipped only when both still match, so a changed file or a
 * parser fix sends it again; a document with a conflict, a waiting dividend or a gap is never recorded and goes again
 * every run, so the document that books the dividend is seen when it arrives. `--force` sends every
 * document.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { BrokerDividendStatementApplyDetails, BrokerDividendStatementPayload } from "nw-tracker-contracts";
import { writeFileAtomic } from "../paths.js";
import { readJsonStateFile } from "../stateFile.js";

type RecordedDocument = { name: string; payload_sha256: string; recorded_at: string };
export type RecordedAcciones = { documents: Record<string, RecordedDocument> };

export function recordedAccionesFile(accionesDir: string): string {
  return path.join(accionesDir, ".recorded.json");
}

export function readRecordedAcciones(file: string): RecordedAcciones {
  const raw = readJsonStateFile(file);
  if (raw == null) return { documents: {} };
  const documents = raw.documents;
  if (documents == null || typeof documents !== "object" || Array.isArray(documents)) throw new Error(`${file} has no "documents" object — fix or delete it`);
  return { documents: documents as Record<string, RecordedDocument> };
}

export function sha256Hex(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

/** The digest a payload is recorded under (built the same way every run, so its JSON is stable). */
export function payloadSha256(payload: BrokerDividendStatementPayload): string {
  return sha256Hex(JSON.stringify(payload));
}

/** Whether this file, read into this payload, was fully recorded by an earlier run. */
export function isRecorded(state: RecordedAcciones, fileSha256: string, payloadDigest: string): boolean {
  return state.documents[fileSha256]?.payload_sha256 === payloadDigest;
}

/** An applied answer the server is done with: every dividend paired and written or already there. */
export function answerIsClean(details: BrokerDividendStatementApplyDetails): boolean {
  return details.dividends.every((r) => r.conflict == null && r.waiting == null && !r.history_gap);
}

/** Record a document's clean answer, written whole (temp file + rename). */
export function recordAcciones(file: string, state: RecordedAcciones, fileSha256: string, doc: RecordedDocument): void {
  state.documents[fileSha256] = doc;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeFileAtomic(file, JSON.stringify(state, null, 2) + "\n");
}
