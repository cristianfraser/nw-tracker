import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { BankAccountStatementsApplyDetails } from "nw-tracker-contracts";
import { resolveCfraserDir } from "../paths.js";
import { PENDING_LIMIT_DAYS, pendingPastLimit } from "../pendingLimit.js";

/**
 * Cartolas the server refused or could not read stay pending until they import or a person files
 * them away: the inbox pipeline sends only the documents it filed in its own run (organize has
 * moved them out of the inbox), so a refused cartola would otherwise be reported once and its month
 * stay missing in silence. The pending list lives in `cfraser/.cartola-pending.json`, one list per
 * account; every pipeline run sends the pending documents again with its own
 * (`checkingCartolaStepArgs`, `inbox/cartolaSteps.ts`) and `import:checking-cartolas` /
 * `import:cuenta-vista-cartolas` / `import:foreign-checking-cartolas` rewrite the list from the server's answer
 * (`nextPendingCartolas`): a document answered `refused`, `waiting` or `parse_error` stays (its problems
 * reported again), one imported, confirmed or already on file leaves, and one asked for that no
 * reader found (filed away, deleted) leaves with a notice. A PDF reader that fails as a whole, or a
 * send that fails, makes every document the run asked for pending (`parse_error` / `not_sent`,
 * with the reason): a PDF the organizer filed this run has left the inbox and is sent again only
 * from this list. One `waiting` past `PENDING_LIMIT_DAYS` fails the step too, on every run until it is
 * settled (`waitingPastLimitProblems`). The pipeline also records every cartola the organizers file as pending (`not_sent`,
 * `recordFiledCartolas`) before any later step can stop the run, so it leaves the list only once its
 * import answers for it. The file is written through a temp file and a rename.
 */

export type CartolaAccountKey = "checking" | "cuenta-vista" | "foreign-checking";

export type PendingCartola = {
  document: string;
  /** When it first stayed pending (ISO instant). */
  since: string;
  /** Why it is pending: the server's status last time (`refused` | `waiting` | `parse_error`), or `not_sent`. */
  status: string;
  problems: string[];
};

type PendingState = Partial<Record<CartolaAccountKey, PendingCartola[]>>;

export function cartolaPendingPath(): string {
  return path.join(resolveCfraserDir(), ".cartola-pending.json");
}

function readState(file: string): PendingState {
  if (!fs.existsSync(file)) return {};
  const raw = fs.readFileSync(file, "utf8").trim();
  // json-ok: this module wrote the file (writePendingCartolas below)
  return raw ? (JSON.parse(raw) as PendingState) : {};
}

export function readPendingCartolas(account: CartolaAccountKey, file = cartolaPendingPath()): PendingCartola[] {
  return readState(file)[account] ?? [];
}

export function writePendingCartolas(account: CartolaAccountKey, pending: PendingCartola[], file = cartolaPendingPath()): void {
  const state = readState(file);
  if (pending.length > 0) state[account] = pending;
  else delete state[account];
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

/** The document a server file log names: `pdf:<name>`, a cuenta vista slice `pdf:<name>|<month>`. */
export function documentOfFileLog(label: string): string {
  return label.replace(/^pdf:/, "").replace(/\|\d{4}-\d{2}$/, "");
}

/** A real document name (a reader failure is logged under a bare tag such as `pdf`). */
export function isDocumentName(name: string): boolean {
  return /\.(pdf|xlsx)$/i.test(name);
}

export type PendingUpdate = {
  pending: PendingCartola[];
  /** Pending documents that imported (or were found on file) this run. */
  resolved: string[];
  /** Pending documents asked for that no reader found: no longer on disk. */
  dropped: string[];
};

const STAYS = new Set(["refused", "waiting", "parse_error"]);

/** A PDF reader that failed as a whole: the PDFs the run asked it for, and its error. */
export type ReaderFailure = { documents: readonly string[]; error: string };

/**
 * The pending list after a run: `asked` = whether the run asked for a document (its `--only-…`
 * list, or every document of a format read in full), `files` = the server's answer. A run whose
 * PDF reader failed as a whole drops nothing, and every PDF it asked the reader for
 * (`readerFailure`) the server did not answer by name stays pending as `parse_error`.
 */
export function nextPendingCartolas(
  previous: readonly PendingCartola[],
  asked: (document: string) => boolean,
  files: BankAccountStatementsApplyDetails["files"],
  now: string,
  readerFailure: ReaderFailure | null = null
): PendingUpdate {
  const byDocument = new Map<string, BankAccountStatementsApplyDetails["files"]>();
  for (const f of files) {
    const doc = documentOfFileLog(f.file);
    byDocument.set(doc, [...(byDocument.get(doc) ?? []), f]);
  }
  const readerFailed = readerFailure != null || files.some((f) => f.status === "parse_error" && !isDocumentName(documentOfFileLog(f.file)));
  const prior = new Map(previous.map((p) => [p.document, p]));
  const pending: PendingCartola[] = [];
  const resolved: string[] = [];
  const dropped: string[] = [];
  for (const [doc, logs] of byDocument) {
    if (!isDocumentName(doc)) continue;
    const bad = logs.filter((f) => STAYS.has(f.status));
    if (bad.length > 0) {
      pending.push({
        document: doc,
        since: prior.get(doc)?.since ?? now,
        status: bad[0]!.status,
        problems: bad.flatMap((f) => (f.problems.length > 0 ? f.problems : [f.error ?? f.status])),
      });
    } else if (prior.has(doc)) {
      resolved.push(doc);
    }
  }
  const unread = new Set((readerFailure?.documents ?? []).filter((d) => !byDocument.has(d)));
  for (const doc of unread) {
    pending.push({ document: doc, since: prior.get(doc)?.since ?? now, status: "parse_error", problems: [readerFailure!.error] });
  }
  for (const p of previous) {
    if (byDocument.has(p.document) || unread.has(p.document)) continue;
    if (asked(p.document) && !readerFailed) dropped.push(p.document);
    else pending.push(p);
  }
  return { pending, resolved, dropped };
}

/**
 * The step's problems for the cartolas still `waiting` for evidence after the limit every pending
 * document has: each names the document and what is missing. One waiting less is only its notice.
 */
export function waitingPastLimitProblems(pending: readonly PendingCartola[], now: Date): string[] {
  return pending
    .filter((p) => p.status === "waiting" && pendingPastLimit(p.since, now))
    .map(
      (p) =>
        `${p.document}: waiting since ${p.since.slice(0, 10)}, over ${PENDING_LIMIT_DAYS} days: ${p.problems.join("; ")}. ` +
        "This fails every run until that evidence is on file, or the document is moved out of its folder"
    );
}

/**
 * The pending list after a send that failed (nothing was applied): every document of the run
 * (`entries`: the statements and unreadable documents of the payload, and the PDFs a reader that
 * failed as a whole was asked for) is pending with its reason; earlier pending documents stay, each
 * keeping the day it first stayed pending.
 */
export function pendingAfterFailedSend(
  previous: readonly PendingCartola[],
  entries: readonly { document: string; status: string; problem: string }[],
  now: string
): PendingCartola[] {
  const out = new Map(previous.map((p) => [p.document, p]));
  for (const e of entries) {
    if (!isDocumentName(e.document)) continue;
    out.set(e.document, { document: e.document, since: out.get(e.document)?.since ?? now, status: e.status, problems: [e.problem] });
  }
  return [...out.values()];
}

/** The problem a cartola the organizer filed carries until its import step answers for it. */
export const FILED_NOT_SENT_PROBLEM = "filed from the inbox; not sent yet";

/**
 * The pending list once the inbox organizer has filed `documents`: each one not already pending
 * is pending as `not_sent` until the import step answers for it. The organizer has moved them out
 * of the inbox, so a run that stops (or skips the import) before the import step answers would
 * otherwise never send them again. A document already pending keeps its entry.
 */
export function pendingWithFiled(previous: readonly PendingCartola[], documents: readonly string[], now: string): PendingCartola[] {
  const out = new Map(previous.map((p) => [p.document, p]));
  for (const doc of documents) {
    if (!isDocumentName(doc) || out.has(doc)) continue;
    out.set(doc, { document: doc, since: now, status: "not_sent", problems: [FILED_NOT_SENT_PROBLEM] });
  }
  return [...out.values()];
}

/** Record the cartolas the organizer filed as pending (`pendingWithFiled`); nothing for an empty list. */
export function recordFiledCartolas(account: CartolaAccountKey, documents: readonly string[], now: string, file = cartolaPendingPath()): void {
  if (documents.length === 0) return;
  writePendingCartolas(account, pendingWithFiled(readPendingCartolas(account, file), documents, now), file);
}

/**
 * Short, so the prefix and the hash fit a notice subject's 40 characters; none may start another,
 * since a scope matches by prefix.
 */
const SUBJECT_PREFIXES: Record<CartolaAccountKey, string> = { checking: "checking-", "cuenta-vista": "vista-", "foreign-checking": "foreign-" };

/** The subjects of one account's `cartola-pending` notices start with this: each account's import judges its own. */
export function pendingCartolaSubjectPrefix(account: CartolaAccountKey): string {
  return SUBJECT_PREFIXES[account];
}

/**
 * The pending list as `cartola-pending` notices, one per document (keyed by the account and a hash
 * of the document's name, which is too long and too free for a subject). It only reads the list
 * the import wrote: what stays pending, and why, is decided above.
 */
export function pendingCartolaNotices(account: CartolaAccountKey, pending: readonly PendingCartola[]): { subject: string; text: string }[] {
  return pending.map((p) => ({
    subject: `${pendingCartolaSubjectPrefix(account)}${createHash("sha256").update(p.document).digest("hex").slice(0, 24)}`,
    text: `${p.document} (${account}) is not imported since ${p.since.slice(0, 10)} (${p.status})${p.problems[0] ? `: ${p.problems[0]}` : ""}`,
  }));
}
