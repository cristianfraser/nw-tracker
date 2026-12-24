/**
 * How far back a mail step reads: one rule for every reader (`mailReadWindowDays`).
 *
 * 1. A window named by hand (`--days=`, `--since=`, `--all`) is read as named.
 * 2. A step that has never completed in an inbox of this installation reads the full history its
 *    source allows (`fullHistoryDays`, else `MAIL_FULL_HISTORY_DAYS`), over as many runs as it takes
 *    (`historyRead.ts`).
 * 3. After that, the step's normal window.
 *
 * «Completed» is stored state per step and inbox, never a flag of the command:
 * - a mail stream's cursor (`mailCursor.ts`), written by every read that ended;
 * - for the readers without a cursor (the document sources of `mailFetcher.ts`, the broker mail of
 *   `fetch.ts`), a mark under `cfraser/mail-cursor/completed/`, written here once the
 *   history of that inbox was read to its end. A mail that could not be read does not hold it back.
 *
 * **An installation older than the marks is not new.** Its document ledger or broker-mail state
 * says its readers ran under their normal windows, so the first read under this rule marks every
 * step that existed then as completed in every configured inbox (`STEPS_BEFORE_THE_MARKS`), before
 * it reads anything: nothing there is read again from the start. A step or inbox added later has no
 * mark and reads its full history once.
 */
import fs from "node:fs";
import path from "node:path";
import { ensureDir, resolveCfraserDir, writeFileAtomic } from "../paths.js";

/** The full history of a source that states no bound of its own: ten years. */
export const MAIL_FULL_HISTORY_DAYS = 3650;

/** The broker mail reader's step name (the document sources are named by their `MAIL_DOCUMENT_SOURCES` key). */
export const BROKER_MAIL_STEP = "broker-emails";

/**
 * The readers that kept no completion state before the marks existed. Closed: a reader added after
 * them is never adopted, so this list never grows.
 */
export const STEPS_BEFORE_THE_MARKS = [
  "santander-docs",
  "lider-boletas",
  "lider-statements",
  "fintual-docs",
  "fintual-dj1929",
  "apple-mail",
  "afc-cartolas",
  "buk-payslip-mails",
  BROKER_MAIL_STEP,
] as const;

export function mailReadWindowDays(o: {
  /** A window named by hand; it wins. */
  explicitDays?: number;
  /** The step has no completion state in this inbox. */
  neverCompleted: boolean;
  /** The source's own bound on its history, when it has one. */
  fullHistoryDays?: number;
  /** The step's normal window. */
  normalDays: number;
}): number {
  if (o.explicitDays != null) return o.explicitDays;
  return o.neverCompleted ? (o.fullHistoryDays ?? MAIL_FULL_HISTORY_DAYS) : o.normalDays;
}

function marksDir(): string {
  return path.join(resolveCfraserDir(), "mail-cursor", "completed");
}

/** A step, stream or inbox as a file name. */
export function mailSlug(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

function markFile(step: string, inbox: string, dir: string = marksDir()): string {
  return path.join(dir, `${mailSlug(step)}@${mailSlug(inbox)}.json`);
}

/** What the readers without a cursor wrote before the marks existed: either file means they ran. */
function ranBeforeTheMarks(): boolean {
  const dir = resolveCfraserDir();
  return fs.existsSync(path.join(dir, ".scraper-documents.json")) || fs.existsSync(path.join(dir, ".broker-email-state.json"));
}

function writeMark(step: string, inbox: string, fields: { completed_at: string; adopted?: true }, dir?: string): void {
  writeFileAtomic(markFile(step, inbox, dir), `${JSON.stringify({ step, inbox, ...fields })}\n`);
}

/**
 * Call before a reader without a cursor writes anything (not on a dry run): the first call on an
 * installation creates the marks folder and, where the readers ran before the marks existed, marks
 * each of them completed in every inbox of `inboxes`. After it the folder alone says the question
 * was settled, so a ledger written later adopts nothing — which is why the folder appears complete, by
 * a rename: seen half written (a step killed here, a command by hand beside a run), a reader whose
 * mark is not there yet would read ten years of an old installation's mail.
 */
export function settleMailFirstRunState(inboxes: readonly string[], now: Date = new Date()): void {
  if (fs.existsSync(marksDir())) return;
  ensureDir(path.dirname(marksDir()));
  const settling = fs.mkdtempSync(`${marksDir()}.settling-`);
  if (ranBeforeTheMarks()) {
    for (const step of STEPS_BEFORE_THE_MARKS) for (const inbox of inboxes) writeMark(step, inbox, { completed_at: now.toISOString(), adopted: true }, settling);
  }
  try {
    fs.renameSync(settling, marksDir());
  } catch (err) {
    fs.rmSync(settling, { recursive: true, force: true });
    // Another command settled it meanwhile, from the same files.
    if (!fs.existsSync(marksDir())) throw err;
  }
}

/**
 * Whether `step` has completed a read of `inbox`. Before the marks folder exists (a dry run on an
 * installation not settled yet) the answer is what {@link settleMailFirstRunState} would write.
 */
export function mailStepCompleted(step: string, inbox: string, inboxes: readonly string[]): boolean {
  if (!fs.existsSync(marksDir())) return ranBeforeTheMarks() && (STEPS_BEFORE_THE_MARKS as readonly string[]).includes(step) && inboxes.includes(inbox);
  return fs.existsSync(markFile(step, inbox));
}

/** A read of `inbox` ended with nothing left to retry. The first mark stands: it says when the history was read. */
export function markMailStepCompleted(step: string, inbox: string, now: Date = new Date()): void {
  if (fs.existsSync(markFile(step, inbox))) return;
  ensureDir(marksDir());
  writeMark(step, inbox, { completed_at: now.toISOString() });
}
