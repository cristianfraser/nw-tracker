import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { BankName } from "./bankName.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** Repo root (`nw-tracker/`), one level above `ingest/`. */
export function resolveRepoRoot(): string {
  return path.resolve(__dirname, "..", "..");
}

/** Personal-data root (`cfraser/`) — gitignored; everything the fetcher reads or writes lives here. */
export function resolveCfraserDir(): string {
  const env = process.env.CFRASER_CSV_DIR?.trim();
  if (env) return path.resolve(env);
  return path.join(resolveRepoRoot(), "cfraser");
}

/**
 * Where the fetchers stage documents for `npm run import:cfraser-inbox`, shared by both banks.
 * Every file in it comes from a fetcher that knows its source: the Lider statement fetcher names
 * its PDF `lider-<mail date> <number>.pdf`, which is how the organizer knows the issuer; Santander's
 * mailed PDFs keep the bank's names and are classified by their text; the session's workbooks are
 * filed by the bank's own filename.
 */
export function resolveInboxDir(): string {
  const env = process.env.CFRASER_INBOX_DIR?.trim();
  if (env) return path.resolve(env);
  return path.join(resolveCfraserDir(), "inbox");
}

/** Raw API captures + screenshots from `--capture` runs, per bank. */
export function resolveCaptureDir(bank: BankName): string {
  return path.join(resolveCfraserDir(), `${bank}-captures`);
}

/** Movement JSON staged for the nw-tracker importer, per bank. */
export function resolveMovementsDir(bank: BankName): string {
  return path.join(resolveCfraserDir(), `${bank}-movements`);
}

/**
 * Structured statement JSON, saved next to — not instead of — the PDF. The PDF stays the source of
 * record until the two can be diffed on the same statement.
 */
export function resolveStatementJsonDir(bank: BankName): string {
  return path.join(resolveCfraserDir(), `${bank}-statement-json`);
}

/** What a source answered, as received (`rawReadings.ts`); its name keeps it in the nightly copy, which leaves `*-captures` out. */
export function resolveReadingsDir(source: string): string {
  return path.join(resolveCfraserDir(), `${source}-readings`);
}

/**
 * Chrome profile the fetcher drives, one per bank. Deliberately NOT the user's own profile: that one
 * is locked while Chrome runs, and a dedicated directory keeps each bank session isolated and
 * disposable. Persistence is what carries cookies and device trust between nightly runs — and for
 * Lider it is the session a person signed in to (`python/lider_hand_check.py`).
 */
export function resolveBrowserProfileDir(bank: BankName): string {
  return path.join(resolveCfraserDir(), `.browser-profile-${bank}`);
}

/** The promotions reader's own Chrome profile: never a bank session's (`fetch:santander-promos`). */
export function resolveSantanderPromosProfileDir(): string {
  return path.join(resolveCfraserDir(), ".santander-promos-profile");
}

/** The Chrome profile of the Fintual sign-in (`fetch:fintual-session`): it keeps the site's own session between runs. */
export function resolveFintualProfileDir(): string {
  return path.join(resolveCfraserDir(), ".browser-profile-fintual");
}

export function ensureDir(dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

const tempBeside = (file: string): string => path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.tmp`);

/**
 * Writes `file` through a hidden temp file beside it and a rename, so a crash mid-write leaves the
 * previous content (or nothing), never a truncated file a later read chokes on. `mode`: the file's, when not the default.
 */
export function writeFileAtomic(file: string, data: string | Buffer, mode?: number): void {
  const tmp = tempBeside(file);
  try {
    fs.writeFileSync(tmp, data, { mode });
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

/** An answer of a site that could not be kept: the read fails, whatever its caller does with a site's own errors. */
export class AnswerNotKeptError extends Error {
  constructor(file: string, cause: unknown) {
    super(`${path.basename(file)} could not be written: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
  }
}

/**
 * What tells apart the names of one instant: nothing for the first, then `_002`, `_003`. By name, `_002` sorts after the
 * first and before anything of a later instant.
 */
export const nthInName = (n: number): string => (n === 1 ? "" : `_${String(n).padStart(3, "0")}`);

/** The first n, from 1, whose name is not taken. */
export function firstFreeNth(taken: (n: number) => boolean): number {
  let n = 1;
  while (taken(n)) n++;
  return n;
}

/**
 * {@link createAnswerFile} of a name made from the time, which two writes of one millisecond share: the file is the first
 * of `nameOf(1)`, `nameOf(2)`, … that is free. Returns it.
 */
export function createFirstFreeAnswerFile(nameOf: (n: number) => string, data: string | Buffer): string {
  for (let n = 1; ; n++) {
    const file = nameOf(n);
    try {
      createAnswerFile(file, data);
      return file;
    } catch (err) {
      // Not there: the write failed for another reason than the name.
      if (!fs.existsSync(file)) throw err;
    }
  }
}

/** Creates a file of personal content (a site's answer, a document handed in), whole or not at all, in a folder and with a mode that are the owner's alone. One that is there already throws. */
export function createAnswerFile(file: string, data: string | Buffer): void {
  const tmp = tempBeside(file);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    // One that was there, made before this rule.
    fs.chmodSync(path.dirname(file), 0o700);
    try {
      fs.writeFileSync(tmp, data, { mode: 0o600 });
      // A rename would replace another run's file.
      fs.linkSync(tmp, file);
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  } catch (err) {
    throw new AnswerNotKeptError(file, err);
  }
}
