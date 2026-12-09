/**
 * Receipt photos uploaded on the groceries page. The ingest service owns the documents (it files,
 * lists, thumbnails, retries and sets aside each one; `GROCERY_RECEIPTS_FEEDER_PATH`); the server
 * forwards each request, joins the list with the receipts each document became, and asks for the
 * import at once: the hourly poll's «imports» unit run alone, which reads whatever is staged.
 */
import {
  GROCERY_RECEIPT_PHOTOS_RECENT_DAYS,
  GROCERY_RECEIPTS_FEEDER_PATH,
  GROCERY_STAGED_DIR_RE,
  groceryReceiptRefusalSchema,
  groceryReceiptUploadAnswerSchema,
  groceryStagedReceiptsSchema,
  type GroceryReceiptImportStart,
  type GroceryReceiptPhoto,
  type GroceryReceiptPhotosPayload,
  type GroceryReceiptPhotoUploadResult,
  type GroceryStagedReceipt,
} from "nw-tracker-contracts";
import { db } from "./db.js";
import { ingestFeederHeaders, resolveIngestServiceUrl } from "./ingestFeeder.js";
import { startManualIngestUnitRun } from "./ingestRunScheduler.js";
import { InputError } from "./inputError.js";
import { jobKindForIngestRun, type JobRow } from "./jobQueue.js";

/** The unit that imports staged grocery receipts (the inbox pipeline runs `import:grocery-receipts`). */
const IMPORT_POLL = "hourly" as const;
const IMPORT_UNIT = "imports";

const FEEDER_TIMEOUT_MS = 60_000;

/** The feeder did not answer: the routes answer 503 `{reason: "ingest_unavailable"}`. */
export class IngestServiceUnavailable extends Error {
  constructor(detail: string) {
    super(`The ingest service at ${resolveIngestServiceUrl()} did not answer (${detail})`);
  }
}

async function feederFetch(path: string, init: { method: "GET" | "POST"; body?: unknown }): Promise<Response> {
  try {
    return await fetch(`${resolveIngestServiceUrl()}${GROCERY_RECEIPTS_FEEDER_PATH}${path}`, {
      method: init.method,
      headers: ingestFeederHeaders(),
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      signal: AbortSignal.timeout(FEEDER_TIMEOUT_MS),
    });
  } catch (err) {
    throw new IngestServiceUnavailable(err instanceof Error ? err.message : String(err));
  }
}

/** A feeder refusal becomes the same status for the page; anything else unexpected throws. */
async function feederJson(res: Response, what: string): Promise<unknown> {
  const text = await res.text();
  let json: unknown = null;
  try {
    // json-ok: not JSON reads as null; every caller parses the answer with its zod schema or ignores it
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  if (res.ok) return json;
  const refused = groceryReceiptRefusalSchema.safeParse(json);
  if (refused.success && (res.status === 400 || res.status === 404 || res.status === 409)) {
    throw new InputError(refused.data.message, res.status, { reason: refused.data.error });
  }
  throw new Error(`ingest ${GROCERY_RECEIPTS_FEEDER_PATH} ${what} answered HTTP ${res.status}: ${text.slice(0, 300)}`);
}

function requireDir(dir: string): string {
  if (!GROCERY_STAGED_DIR_RE.test(dir)) throw new InputError(`No staged receipt ${dir}`, 404, { reason: "unknown_receipt" });
  return dir;
}

/** Queue the import (one queued job at a time: a second ask moves the queued one up). */
export function startGroceryReceiptImport(now: Date): GroceryReceiptImportStart {
  const outcome = startManualIngestUnitRun(IMPORT_POLL, IMPORT_UNIT, now);
  if (outcome.status === "refused") return { status: "not_started", reason: outcome.reason };
  return { status: "queued", job_id: outcome.job_id };
}

function importJobState(): GroceryReceiptPhotosPayload["import"] {
  const key = `${jobKindForIngestRun("unit")}:${IMPORT_POLL}:${IMPORT_UNIT}`;
  const job = db
    .prepare(
      `SELECT * FROM jobs WHERE dedupe_key = ? AND status IN ('queued', 'running')
       ORDER BY CASE status WHEN 'running' THEN 0 ELSE 1 END, id LIMIT 1`
    )
    .get(key) as JobRow | undefined;
  if (!job) return { state: "idle", job_id: null };
  return { state: job.status === "running" ? "running" : "queued", job_id: job.id };
}

type ReceiptJoin = GroceryReceiptPhoto["receipt"] & {};

function receiptsById(ids: readonly number[]): Map<number, ReceiptJoin> {
  if (ids.length === 0) return new Map();
  const rows = db
    .prepare(
      `SELECT id, purchased_at, store_chain, branch, total_clp FROM grocery_receipts
       WHERE id IN (${ids.map(() => "?").join(", ")})`
    )
    .all(...ids) as ReceiptJoin[];
  return new Map(rows.map((r) => [r.id, r]));
}

/** Waiting and failed documents always; imported and duplicate ones only while recent. */
export function photosToShow(staged: readonly GroceryStagedReceipt[], now: Date): GroceryStagedReceipt[] {
  const since = now.getTime() - GROCERY_RECEIPT_PHOTOS_RECENT_DAYS * 86_400_000;
  return staged.filter((s) => {
    if (s.state === "waiting" || s.state === "failed") return true;
    const at = Date.parse(s.imported_at ?? s.staged_at ?? "");
    return Number.isFinite(at) && at >= since;
  });
}

export async function listGroceryReceiptPhotos(now: Date): Promise<GroceryReceiptPhotosPayload> {
  const res = await feederFetch("", { method: "GET" });
  const { receipts } = groceryStagedReceiptsSchema.parse(await feederJson(res, "list"));
  const shown = photosToShow(receipts, now);
  const byId = receiptsById([...new Set(shown.flatMap((s) => (s.receipt_id == null ? [] : [s.receipt_id])))]);
  return {
    photos: shown.map((s) => ({ ...s, receipt: s.receipt_id == null ? null : byId.get(s.receipt_id) ?? null })),
    import: importJobState(),
  };
}

export async function uploadGroceryReceiptPhoto(
  file: { originalname: string; buffer: Buffer },
  lastModified: string | null,
  now: Date
): Promise<GroceryReceiptPhotoUploadResult> {
  const res = await feederFetch("", {
    method: "POST",
    body: { filename: file.originalname, last_modified: lastModified, content_base64: file.buffer.toString("base64") },
  });
  const answer = groceryReceiptUploadAnswerSchema.parse(await feederJson(res, "upload"));
  // The same bytes again were filed (and imported, or failed) before: nothing new to import.
  return { ...answer, import: answer.status === "staged" ? startGroceryReceiptImport(now) : null };
}

/** The thumbnail's bytes (JPEG), made and cached by the feeder. */
export async function groceryReceiptPhotoThumbnail(dir: string): Promise<Buffer> {
  const res = await feederFetch(`/${requireDir(dir)}/thumbnail`, { method: "GET" });
  if (!res.ok) await feederJson(res, "thumbnail");
  return Buffer.from(await res.arrayBuffer());
}

export async function retryGroceryReceiptPhoto(dir: string, now: Date): Promise<GroceryReceiptImportStart> {
  await feederJson(await feederFetch(`/${requireDir(dir)}/retry`, { method: "POST" }), "retry");
  return startGroceryReceiptImport(now);
}

export async function removeGroceryReceiptPhoto(dir: string): Promise<void> {
  await feederJson(await feederFetch(`/${requireDir(dir)}/remove`, { method: "POST" }), "remove");
}
