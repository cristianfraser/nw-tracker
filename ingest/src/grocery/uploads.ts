/**
 * Receipt documents uploaded in the app (the groceries page), and the staged generic receipts as
 * the app lists them. The ingest service owns the documents; the server only forwards.
 *
 *  - An upload is filed exactly like a photo dropped in the grocery inbox (`stageReceiptDocument`):
 *    one staged dir per document, named by its sha256 — the same bytes twice are one document.
 *    The browser's last-modified date names the dir (ordering only); an upload never carries a
 *    taken-on date: the date printed on the receipt is the only date.
 *  - A staged receipt's state comes from its files: `imported.json` (the server took it),
 *    `parse-error.json` (the parser could not read it), else waiting.
 *  - Retry deletes `parse-error.json`, so the next import reads the receipt again.
 *  - Remove sets a never-imported receipt aside in `grocery-receipts/removed/` (never deleted: a
 *    mistaken removal is undone by moving the dir back).
 *  - The thumbnail is a small JPEG made once by `sips` (macOS; reads HEIC and a PDF's first page)
 *    and kept beside the document as `thumb.jpg`.
 */
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  GROCERY_STAGED_DIR_RE,
  type GroceryReceiptRefusal,
  type GroceryReceiptUploadAnswer,
  type GroceryStagedReceipt,
} from "nw-tracker-contracts";
import { resolveCfraserDir } from "../paths.js";
import { sourceForFile, stagedReceiptDirName, stagedSourceKeys, stageReceiptDocument } from "./inbox.js";
import { groceryReceiptsStagedDir, PARSE_ERROR_FILE, type GenericStagedMeta, type ImportStamp } from "./stagedReceipts.js";

/** A refusal the service answers with its status (400 / 404 / 409), never a 500. */
export class GroceryReceiptRefused extends Error {
  constructor(
    readonly status: 400 | 404 | 409,
    readonly code: GroceryReceiptRefusal["error"],
    message: string
  ) {
    super(message);
    this.name = "GroceryReceiptRefused";
  }
}

export function groceryReceiptsRemovedDir(cfraserDir = resolveCfraserDir()): string {
  return path.join(cfraserDir, "grocery-receipts", "removed");
}

export type GroceryUploadDirs = { stagedDir: string; removedDir: string };

export function defaultGroceryUploadDirs(): GroceryUploadDirs {
  return { stagedDir: groceryReceiptsStagedDir(), removedDir: groceryReceiptsRemovedDir() };
}

/** File one uploaded receipt document. */
export function stageGroceryReceiptUpload(
  upload: { filename: string; lastModified: Date | null; content: Buffer },
  dirs: GroceryUploadDirs = defaultGroceryUploadDirs(),
  now = new Date()
): GroceryReceiptUploadAnswer {
  // The browser may send a path or no extension; only the last segment's extension decides.
  const name = path.basename(upload.filename);
  const source = sourceForFile(name);
  if (source === null) {
    throw new GroceryReceiptRefused(400, "unsupported_file", `${name}: only receipt photos and PDFs can be uploaded`);
  }
  const sha = crypto.createHash("sha256").update(upload.content).digest("hex");
  const existing = stagedSourceKeys(dirs.stagedDir).get(sha);
  if (existing) return { status: "duplicate", dir: existing };
  const dirName = stagedReceiptDirName(upload.lastModified ?? now, source, sha);
  stageReceiptDocument(
    { stagedDir: dirs.stagedDir, dirName, source, sha, originalName: name, ingestedAt: now.toISOString(), photoTakenOn: null },
    (dest) => {
      // Written beside it and renamed: the parser never sees half a file.
      const tmp = path.join(path.dirname(dest), `.upload-${process.pid}.tmp`);
      fs.writeFileSync(tmp, upload.content, { mode: 0o600 });
      fs.renameSync(tmp, dest);
    }
  );
  return { status: "staged", dir: dirName };
}

function readJson<T>(file: string): T | null {
  // json-ok: staged files this repo wrote: inbox.ts's meta.json, stagedReceipts.ts's stamp, the parser's parse-error.json
  return fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, "utf8")) as T) : null;
}

/** Every staged generic receipt (photos and hand-saved PDFs) and where it stands, newest first. */
export function listGroceryStagedReceipts(dirs: GroceryUploadDirs = defaultGroceryUploadDirs()): GroceryStagedReceipt[] {
  if (!fs.existsSync(dirs.stagedDir)) return [];
  const out: GroceryStagedReceipt[] = [];
  for (const name of fs.readdirSync(dirs.stagedDir)) {
    const dir = path.join(dirs.stagedDir, name);
    const meta = readJson<Partial<GenericStagedMeta>>(path.join(dir, "meta.json"));
    if (meta == null || (meta.source !== "photo" && meta.source !== "pdf")) continue;
    const stamp = readJson<ImportStamp>(path.join(dir, "imported.json"));
    const parseError = readJson<{ error: string }>(path.join(dir, PARSE_ERROR_FILE));
    const state: GroceryStagedReceipt["state"] = stamp
      ? stamp.receipt_status === "skipped_duplicate"
        ? "duplicate"
        : "imported"
      : parseError
        ? "failed"
        : "waiting";
    out.push({
      dir: name,
      source: meta.source,
      original_name: meta.original_name ?? null,
      staged_at: meta.ingested_at ?? null,
      state,
      error: state === "failed" ? parseError!.error : null,
      receipt_id: stamp?.receipt_id ?? null,
      imported_at: stamp?.imported_at ?? null,
    });
  }
  return out.sort((a, b) => (b.staged_at ?? "").localeCompare(a.staged_at ?? "") || b.dir.localeCompare(a.dir));
}

/** The staged dir of `name`, which must be a staged dir's name (never a path) that exists. */
function stagedDirOf(name: string, dirs: GroceryUploadDirs): string {
  const dir = path.join(dirs.stagedDir, name);
  if (!GROCERY_STAGED_DIR_RE.test(name) || !fs.existsSync(path.join(dir, "meta.json"))) {
    throw new GroceryReceiptRefused(404, "unknown_receipt", `no staged receipt ${name}`);
  }
  return dir;
}

/** Read a receipt the parser could not read again, at the next import. */
export function retryGroceryReceipt(name: string, dirs: GroceryUploadDirs = defaultGroceryUploadDirs()): void {
  const dir = stagedDirOf(name, dirs);
  const errorFile = path.join(dir, PARSE_ERROR_FILE);
  if (!fs.existsSync(errorFile)) throw new GroceryReceiptRefused(409, "not_failed", `${name} has no failed read to retry`);
  fs.rmSync(errorFile);
}

/** Set a receipt that was never imported aside (a photo of something else, a bad shot). */
export function removeGroceryReceipt(name: string, dirs: GroceryUploadDirs = defaultGroceryUploadDirs()): void {
  const dir = stagedDirOf(name, dirs);
  if (fs.existsSync(path.join(dir, "imported.json"))) {
    throw new GroceryReceiptRefused(409, "imported", `${name} was imported; its receipt is on file`);
  }
  fs.mkdirSync(dirs.removedDir, { recursive: true });
  const dest = path.join(dirs.removedDir, name);
  if (fs.existsSync(dest)) throw new Error(`${dest} already exists — inspect it by hand`);
  fs.renameSync(dir, dest);
}

const THUMB_FILE = "thumb.jpg";
const THUMB_MAX_PX = 320;

/** A small JPEG of the receipt document, made once. */
export function groceryReceiptThumbnail(name: string, dirs: GroceryUploadDirs = defaultGroceryUploadDirs()): Buffer {
  const dir = stagedDirOf(name, dirs);
  const thumb = path.join(dir, THUMB_FILE);
  if (!fs.existsSync(thumb)) {
    const meta = readJson<Partial<GenericStagedMeta>>(path.join(dir, "meta.json"))!;
    if (!meta.original_file) throw new Error(`${dir}: meta.json without original_file`);
    const tmp = path.join(dir, `.thumb-${process.pid}.jpg`);
    execFileSync("sips", ["-s", "format", "jpeg", "-Z", String(THUMB_MAX_PX), path.join(dir, meta.original_file), "--out", tmp], {
      stdio: "ignore",
      timeout: 30_000,
    });
    fs.renameSync(tmp, thumb);
  }
  return fs.readFileSync(thumb);
}
