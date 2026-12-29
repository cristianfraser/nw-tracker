/**
 * The one way mail is read out of the inboxes. Every search runs on All Mail (archived mail counts),
 * with a `SINCE` that survives Gmail's DST blind day (`searchSinceCandidates`), inside a session
 * that is opened again when the connection drops (`MailSession`; `archiveMails` takes the command's).
 *
 * Two shapes:
 * - `fetchMailDocuments(source)`: a source DECLARES which mails it takes (sender or Gmail query,
 *   subject → document kind, and optionally a kind for any other mail that carries a PDF) and what
 *   each mail's documents are (`documents`); this module walks the window, skips what the document
 *   ledger already holds, writes, records and reports. A document is recorded once it is written or
 *   found already on disk, never when it failed.
 * - `archiveMails`: one sender's mails over a date range staged as text (the decoders read them),
 *   rewritten each time. Its core (`archiveUids`: UIDs → mails through the mail cache) also serves
 *   the mail streams (`mailCursor.ts`), which read only the UIDs past their cursor.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { FetchMessageObject, FetchQueryObject, ImapFlow, SearchObject } from "imapflow";
import { hasDocument, recordDocument, type DocumentSource } from "../documentLedger.js";
import { ensureDir, resolveCfraserDir, writeFileAtomic } from "../paths.js";
import { log, logStep } from "../log.js";
import { forgetHistoryProgress, historyMonths, readHistory, retrySkippedMails } from "./historyRead.js";
import { MAIL_FULL_HISTORY_DAYS, mailReadWindowDays, mailStepCompleted, markMailStepCompleted, settleMailFirstRunState } from "./firstRun.js";
import { gmailQueryAsImap } from "./gmailQuery.js";
import { MailCache } from "./mailCache.js";
import { isImapConnectionError, MailboxUnreadableError } from "./imapErrors.js";
import type { InboxRef, MailSession } from "./imapSession.js";
import {
  decodedBodyLinks,
  decodedBodyText,
  htmlBodyPartFromStructure,
  mailDocumentLedgerKey,
  mimeBodyToText,
  attachmentsFromStructure,
  pdfAttachmentsFromStructure,
  safeAttachmentName,
  type AttachmentNode,
} from "./mime.js";

/**
 * How far back a document fetch looks once it has completed in an inbox (`firstRun.ts`: before
 * that, the source's full history); the ledger bounds the rest. One missed month plus mail lag.
 */
export const DEFAULT_MAIL_WINDOW_DAYS = 45;

/**
 * Gmail evaluates `SINCE` in the account's zone and answers NOTHING for the calendar day a DST
 * transition removes an hour from: `SINCE 06-Sep-2026` (Chile's 2026 spring-forward day) came
 * back empty while `05-Sep` and `07-Sep` returned the mails — verified against the raw SEARCH
 * replies on 2026-09-08, after the watermark had sat on that day since a Saturday-night mail and
 * every poll for two days had been blind to a «Pagamos tu retiro». The broken day is unknowable
 * in general, so the search starts a day before the one asked for and, when that returns nothing,
 * is repeated from two days before: two consecutive days cannot both be transition days, and the
 * callers drop what is older than they asked for, so the wider window costs a few envelopes and
 * never a message.
 */
export function searchSinceCandidates(since: Date): Date[] {
  return [1, 2].map((daysBack) => new Date(since.getTime() - daysBack * 86_400_000));
}

export type MailQuery = { from: string; subject?: string } | { gmraw: string };

/** Several senders in one search (IMAP `OR FROM … FROM …`): a reader with one watermark for all of them. */
export type AnySenderQuery = { or: { from: string }[] };

/**
 * The error for a search imapflow answered `false` (it swallows the command's failure, a dropped
 * connection's included): it must never read as «no mail». On a connection imapflow already marks
 * unusable it carries `NoConnection`, so the session runs the unit again on a new one.
 */
export function failedSearchError(client: ImapFlow, what: string): Error {
  const message = `the search ${what} failed`;
  return client.usable === false ? Object.assign(new Error(message), { code: "NoConnection" }) : new MailboxUnreadableError(message);
}

/** A mailbox command's failure as the session sorts it: the connection's stays as thrown (it is retried). */
async function ofThisMailbox<T>(command: () => Promise<T>): Promise<T> {
  try {
    return await command();
  } catch (err) {
    if (isImapConnectionError(err)) throw err;
    throw new MailboxUnreadableError(err instanceof Error ? err.message : String(err), { cause: err });
  }
}

/** A query as this server takes it: Gmail's own search is translated for any other (`gmailQuery.ts`). */
export function serverQuery(client: ImapFlow, query: MailQuery | AnySenderQuery): SearchObject {
  return "gmraw" in query && !client.capabilities.has("X-GM-EXT-1") ? gmailQueryAsImap(query.gmraw) : query;
}

/** UIDs of the mails `query` names from `since` (DST-safe) up to `before`, if given; a failed search throws. */
export async function searchMailSince(client: ImapFlow, query: MailQuery | AnySenderQuery, since: Date, before?: Date): Promise<number[]> {
  for (const candidate of searchSinceCandidates(since)) {
    const found = await client.search({ ...serverQuery(client, query), since: candidate, ...(before ? { before } : {}) }, { uid: true });
    if (!Array.isArray(found)) throw failedSearchError(client, `${JSON.stringify(query)} since ${candidate.toISOString().slice(0, 10)}`);
    if (found.length > 0) return found;
  }
  return [];
}

/**
 * All Mail's path per connection: listing the mailboxes costs a round trip, and a command reads
 * many streams on one connection. Keyed by the client, so a connection opened again (`MailSession`
 * after a drop) lists once more.
 */
const allMailPaths = new WeakMap<ImapFlow, string>();

/** Run `fn` with All Mail open read-only. */
export async function withAllMail<T>(client: ImapFlow, fn: () => Promise<T>): Promise<T> {
  let allMailPath = allMailPaths.get(client);
  if (allMailPath == null) {
    // Unverified against Proton Bridge: whether its «All Mail» holds Spam and Trash, which Gmail's leaves out.
    const allMail = (await ofThisMailbox(() => client.list())).find((b) => b.specialUse === "\\All" || b.path === "All Mail");
    if (!allMail) throw new MailboxUnreadableError("No All Mail folder on this account (Gmail and Proton have one)");
    allMailPath = allMail.path;
    allMailPaths.set(client, allMailPath);
  }
  const found = allMailPath;
  const lock = await ofThisMailbox(() => client.getMailboxLock(found, { readOnly: true }));
  try {
    return await fn();
  } finally {
    lock.release();
  }
}

async function downloadPart(client: ImapFlow, uid: number, part: string | undefined): Promise<{ bytes: Buffer; charset: string }> {
  const download = await client.download(String(uid), part, { uid: true });
  const chunks: Buffer[] = [];
  for await (const chunk of download.content) chunks.push(Buffer.from(chunk));
  return { bytes: Buffer.concat(chunks), charset: String(download.meta?.charset ?? "utf-8").toLowerCase() };
}

// ---------------------------------------------------------------------------------------------
// Documents
// ---------------------------------------------------------------------------------------------

/** A mail a source takes, as its envelope and structure describe it. */
export type WantedMail = {
  uid: number;
  messageId: string;
  subject: string;
  date: Date;
  /** The document kind its subject announces, or the source's `pdfMailKind` (the ledger kind). */
  kind: string;
  /** `YYYY-MM-DD-<message id slug>`: the per-mail ledger key. */
  mailKey: string;
  pdfs: AttachmentNode[];
  /** The `.csv` attachments (a source that takes a CSV reads these; the others ignore them). */
  csvs: AttachmentNode[];
  bodyPart: string | null;
};

/** What a document's write reports. */
export type MailWriteOutcome = { written: true } | { already: string } | { error: string };

/** Reads parts of the mail being staged. */
export interface MailReader {
  part(part: string | undefined): Promise<{ bytes: Buffer; charset: string }>;
  /** The decoded text of the mail's html (else plain) body, cut at `maxChars`; "" without one. */
  bodyText(maxChars: number): Promise<string>;
}

/**
 * One document a mail carries. `skip`: the mail is left alone and NOT recorded (an attachment
 * shape the source does not take); `error`: the same, and the fetch fails; `refuse`: not
 * downloaded but recorded, so it is reported once — as a notice of the fetch — and skipped after.
 */
export type MailDocument =
  | { key: string; file: string; write(read: MailReader): Promise<MailWriteOutcome> }
  | { key: string; skip: string }
  | { key: string; error: string }
  | { key: string; refuse: string };

export type MailSource = {
  /** Log and session label («Lider boletas»). */
  label: string;
  /** Document-ledger source («lider», «santander»). */
  ledger: DocumentSource;
  query: MailQuery;
  /** The one address a mail's From must be: the search's `from` also matches a display name, which anybody writes. */
  senderAddress?: string;
  /** The document kind a subject announces, or null for a mail the source does not take. */
  kindOf(subject: string): string | null;
  /** Newest first: when a document is sent twice, the later copy is the one kept. */
  newestFirst?: boolean;
  /**
   * The kind of a mail whose subject maps to no kind but which carries a PDF attachment: set by a
   * source whose sender mails only its own documents, so a renamed document mail is fetched anyway
   * and its PDF classified by what it prints (the inbox organizer holds what is not ours).
   */
  pdfMailKind?: string;
  /** The source's own bound on its full history (a first read, `--all`); absent: `MAIL_FULL_HISTORY_DAYS`. */
  fullHistoryDays?: number;
  documents(mail: WantedMail): MailDocument[];
  /**
   * Documents an earlier run fetched and could not open (a PDF no password opened), tried again
   * before the mail is read: they stay staged under a name no importer reads, and their mail may be
   * older than the window by now. `file` is the name its document carries (`MailDocument.file`).
   */
  retryStaged?(): { file: string; error?: string }[];
};

export type MailDocumentResult = {
  saved: { kind: string; key: string; file: string }[];
  skipped: { kind: string; key: string; reason: string }[];
  /** Non-empty means the run must fail loudly (an unmapped shape, an undecryptable file). */
  errors: { kind: string; key: string; reason: string }[];
  /** Documents refused this run (recorded, so once each): the fetch step's notices. */
  notices: string[];
};

const ALREADY_FETCHED = "already fetched";
/** The kind a result row carries for a document `retryStaged` tried: it came from the disk, not from a mail. */
const STAGED_RETRY_KIND = "staged-retry";

/**
 * The kind a mail is fetched under, or null when the source does not take it: its subject's kind,
 * else the source's `pdfMailKind` when the mail carries a PDF attachment.
 */
export function mailKindOf(source: Pick<MailSource, "kindOf" | "pdfMailKind">, subject: string, pdfs: readonly AttachmentNode[]): string | null {
  return source.kindOf(subject) ?? (source.pdfMailKind && pdfs.length > 0 ? source.pdfMailKind : null);
}

/** Fetch every document of `source` mailed in the window that the ledger does not hold yet. */
export async function fetchMailDocuments(
  session: MailSession,
  source: MailSource,
  opts: {
    /** The step's name (its `MAIL_DOCUMENT_SOURCES` key): what its completion marks are filed under. */
    step: string;
    windowDays?: number;
    allHistory?: boolean;
    dryRun?: boolean;
  }
): Promise<MailDocumentResult> {
  const dryRun = opts.dryRun === true;
  const explicitDays = opts.allHistory ? (source.fullHistoryDays ?? MAIL_FULL_HISTORY_DAYS) : opts.windowDays;
  const inboxes = session.addresses();
  if (!dryRun) settleMailFirstRunState(inboxes);

  const result: MailDocumentResult = { saved: [], skipped: [], errors: [], notices: [] };
  // What the retry could not open is this run's error once: its mail, if still in the window, is not asked again.
  const stillLocked = new Set<string>();
  for (const r of dryRun ? [] : (source.retryStaged?.() ?? [])) {
    if (r.error == null) {
      result.saved.push({ kind: STAGED_RETRY_KIND, key: r.file, file: r.file });
    } else {
      stillLocked.add(r.file);
      result.errors.push({ kind: STAGED_RETRY_KIND, key: r.file, reason: r.error });
    }
  }
  const readInbox = async (client: ImapFlow, address: string): Promise<void> => {
    // A rerun after a dropped connection starts over: what was written is in the ledger by now. So is
    // a mail another inbox already gave. `saved` and `notices` are recorded there, so they go straight
    // to the result: an inbox that fails later must not lose them. The rest is read again by a rerun.
    const read: Pick<MailDocumentResult, "skipped" | "errors"> = { skipped: [], errors: [] };
    const now = new Date();
    const firstRead = explicitDays == null && !mailStepCompleted(opts.step, address, inboxes);
    const historyDays = source.fullHistoryDays ?? MAIL_FULL_HISTORY_DAYS;
    const days = mailReadWindowDays({ explicitDays, neverCompleted: firstRead, fullHistoryDays: source.fullHistoryDays, normalDays: DEFAULT_MAIL_WINDOW_DAYS });
    const start = new Date(now.getTime() - days * 86_400_000);
    logStep(`e-mail — ${source.label} since ${start.toISOString().slice(0, 10)}${firstRead ? " (first read of this inbox: its full history)" : ""}${dryRun ? " (dry run)" : ""}`);

    /** The mails of `uids` the source takes, by their envelopes. */
    const wantedOf = async (uids: readonly number[]): Promise<WantedMail[]> => {
      const wanted: WantedMail[] = [];
      for await (const msg of fetchUids(client, uids, { envelope: true, bodyStructure: true, uid: true })) {
        const from = msg.envelope?.from ?? [];
        if (source.senderAddress != null && (from.length !== 1 || from[0]?.address?.toLowerCase() !== source.senderAddress)) continue;
        const subject = String(msg.envelope?.subject ?? "").trim();
        const kind = mailKindOf(source, subject, pdfAttachmentsFromStructure(msg.bodyStructure));
        const date = msg.envelope?.date;
        if (!kind || !date) continue;
        wanted.push(wantedMail(msg, subject, kind, date, address));
      }
      return wanted;
    };
    // Collected first, downloaded after: imapflow cannot serve a download while a fetch stream is iterated.
    const take = async (wanted: WantedMail[], errors: MailDocumentResult["errors"]): Promise<void> => {
      wanted.sort((a, b) => (source.newestFirst ? b.date.getTime() - a.date.getTime() : a.date.getTime() - b.date.getTime()));
      for (const mail of wanted) {
        const reader: MailReader = {
          part: (part) => downloadPart(client, mail.uid, part),
          async bodyText(maxChars) {
            if (!mail.bodyPart) return "";
            // A mail of one part has no part to name: the whole message comes, headers and encoding included.
            if (mail.bodyPart === "TEXT") {
              return decodedBodyText((await downloadPart(client, mail.uid, undefined)).bytes).slice(0, maxChars);
            }
            const { bytes } = await downloadPart(client, mail.uid, mail.bodyPart);
            return mimeBodyToText(bytes.toString("utf8"), maxChars);
          },
        };
        for (const doc of source.documents(mail)) {
          const kind = mail.kind;
          if ("error" in doc) {
            errors.push({ kind, key: doc.key, reason: doc.error });
            continue;
          }
          if ("skip" in doc) {
            read.skipped.push({ kind, key: doc.key, reason: doc.skip });
            continue;
          }
          if (hasDocument(source.ledger, kind, doc.key)) {
            read.skipped.push({ kind, key: doc.key, reason: ALREADY_FETCHED });
            continue;
          }
          if ("refuse" in doc) {
            const notice = `${source.label}: not fetched — ${doc.refuse} (mail «${mail.subject}» of ${mail.date.toISOString().slice(0, 10)})`;
            if (!result.notices.includes(notice)) result.notices.push(notice);
            if (!dryRun) recordDocument(source.ledger, kind, doc.key);
            continue;
          }
          // Saved already by another inbox or an earlier attempt: the ledger does not say so in a dry run or with `--force`.
          if (result.saved.some((s) => s.kind === kind && s.key === doc.key)) continue;
          if (dryRun) {
            result.saved.push({ kind, key: doc.key, file: doc.file });
            continue;
          }
          if (stillLocked.has(doc.file)) continue;
          const outcome = await doc.write(reader);
          if ("error" in outcome) {
            errors.push({ kind, key: doc.key, reason: outcome.error });
            continue;
          }
          // Recorded whether it was written or already on disk: either way we have it.
          recordDocument(source.ledger, kind, doc.key);
          if ("already" in outcome) read.skipped.push({ kind, key: doc.key, reason: outcome.already });
          else result.saved.push({ kind, key: doc.key, file: doc.file });
        }
      }
    };
    /** The same, for mails whose errors set them aside instead of failing the fetch (`historyRead.ts`). */
    const takeOrThrow = async (wanted: WantedMail[]): Promise<void> => {
      const errors: MailDocumentResult["errors"] = [];
      await take(wanted, errors);
      if (errors.length > 0) throw new Error(errors.map((e) => e.reason).join("; "));
    };
    await withAllMail(client, async () => {
      if (firstRead) {
        const box = mailboxSnapshot(client);
        const history = await readHistory({
          client,
          step: opts.step,
          inbox: address,
          label: source.label,
          days,
          now,
          budget: session.historyBudget,
          persist: !dryRun,
          box,
          list: async (since) => wantedOf(await searchMailSince(client, source.query, since)),
          read: takeOrThrow,
        });
        session.noteHistory(opts.step, address, history, true);
        if (history.finished && !dryRun) {
          markMailStepCompleted(opts.step, address);
          forgetHistoryProgress(opts.step, address);
        }
        return;
      }
      if (!dryRun) {
        await retrySkippedMails({ client, step: opts.step, inbox: address, now, uidValidity: () => mailboxSnapshot(client).uidValidity, read: async (uid) => takeOrThrow(await wantedOf([uid])) });
      }
      if (explicitDays == null) {
        const months = historyMonths(historyDays, now);
        session.noteHistory(opts.step, address, { done: months, total: months }, false);
      }
      await take((await wantedOf(await searchMailSince(client, source.query, start))).filter((mail) => mail.date >= start), read.errors);
    });
    result.skipped.push(...read.skipped);
    result.errors.push(...read.errors);
    // The whole history read by hand completes the step too; a shorter window says nothing about the rest.
    if (!dryRun && opts.allHistory === true && read.errors.length === 0) {
      markMailStepCompleted(opts.step, address);
      forgetHistoryProgress(opts.step, address);
    }
  };
  if (!dryRun) session.noteOldMail(opts.step, source.label, []);
  await session.runAll(source.label, (client, inbox) => readInbox(client, inbox.address));

  for (const s of result.saved) log(`e-mail: ${source.label} ${s.kind} ${s.key} → ${s.file}`);
  const already = result.skipped.filter((s) => s.reason === ALREADY_FETCHED).length;
  for (const s of result.skipped) if (s.reason !== ALREADY_FETCHED) log(`e-mail: ${source.label} ${s.key} skipped (${s.reason})`);
  if (already > 0) log(`e-mail: ${already} ${source.label} document(s) already fetched`);
  for (const e of result.errors) log(`e-mail: ${source.label} ${e.key} ERROR (${e.reason})`);
  for (const n of result.notices) log(`e-mail: NOTICE ${n}`);
  if (result.saved.length === 0 && result.errors.length === 0) log(`e-mail: nothing new from ${source.label}`);
  return result;
}

function wantedMail(msg: FetchMessageObject, subject: string, kind: string, date: Date, address: string): WantedMail {
  // A UID names a mail in one inbox only. UID first: the ledger key cuts a long id.
  const messageId = String(msg.envelope?.messageId ?? `uid-${msg.uid}-${address}`);
  return {
    uid: msg.uid,
    messageId,
    subject,
    date,
    kind,
    mailKey: mailDocumentLedgerKey(date, messageId),
    pdfs: pdfAttachmentsFromStructure(msg.bodyStructure),
    csvs: attachmentsFromStructure(msg.bodyStructure, ".csv"),
    bodyPart: htmlBodyPartFromStructure(msg.bodyStructure),
  };
}

/**
 * The document of a mail that carries exactly one PDF the source takes, saved as
 * `<mail date> <attachment name>` under `dir` (left alone when already there: same bytes, and
 * the importer may be reading it).
 */
export function singlePdfDocument(
  mail: WantedMail,
  opts: {
    dir: () => string;
    accept?: (filename: string) => boolean;
    fallbackName: string;
    shape: string;
    /** Before the date (`<prefix><mail date> <attachment>`): a name that says which source wrote the file. */
    namePrefix?: string;
  }
): MailDocument {
  const pdfs = opts.accept ? mail.pdfs.filter((a) => opts.accept!(a.filename)) : mail.pdfs;
  if (pdfs.length !== 1) {
    return { key: mail.mailKey, error: `expected exactly one ${opts.shape}, got [${mail.pdfs.map((a) => a.filename).join(", ") || "no pdf attachments"}]` };
  }
  const name = `${opts.namePrefix ?? ""}${mail.date.toISOString().slice(0, 10)} ${safeAttachmentName(pdfs[0]!.filename, opts.fallbackName)}`;
  return {
    key: mail.mailKey,
    file: name,
    async write(read) {
      const target = path.join(ensureDir(opts.dir()), name);
      if (fs.existsSync(target)) return { already: `${name} already on disk` };
      fs.writeFileSync(target, (await read.part(pdfs[0]!.part)).bytes);
      return { written: true };
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Archives
// ---------------------------------------------------------------------------------------------

export type ArchivedMail = {
  message_id: string;
  /** Sending time on the Chile clock, `YYYY-MM-DD HH:MM`. */
  sent_at_chile: string;
  from: string;
  /** The sender's display name («Konko Active»), when the mail names one. */
  from_name?: string;
  subject: string;
  text: string;
  /** PDF attachments the archive was asked for: the saved file and its `pdftotext -layout` text. */
  attachments?: { filename: string; file: string; text: string }[];
  /** The body's links the archive was asked for (`ArchiveSpec.link`), in order, each once. */
  links?: string[];
};

const chileClock = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "America/Santiago",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

/** Which mails an archive reads and how it stages them: the sender (or query), the subjects, the cache. */
export type ArchiveSpec = {
  /** The sender, as IMAP FROM matches it (an address or a domain)… */
  from?: string;
  /** …or a Gmail search query, for mails many senders send in one layout. */
  gmraw?: string;
  label: string;
  wantSubject: (subject: string) => boolean;
  /** Drops a mail by its text (it runs on cached mails too). */
  keep?: (mail: ArchivedMail) => boolean;
  /** Folder under `cfraser/` (its mail cache and attachments live by it). */
  dir: string;
  /**
   * PDF attachments to keep, by file name: each is saved under `cfraser/<dir>/attachments/` and its
   * `pdftotext -layout` text staged with the mail.
   */
  pdfAttachment?: (filename: string) => boolean;
  /**
   * Links to keep, by URL: the body's text drops them, and some senders print what joins their
   * mails (an order's id) only in a link.
   */
  link?: (href: string) => boolean;
};

/** The IMAP search an archive spec names (exactly one of `from` / `gmraw`). */
export function archiveQuery(spec: Pick<ArchiveSpec, "from" | "gmraw">): MailQuery {
  if (!spec.from === !spec.gmraw) throw new Error("an archive takes exactly one of from / gmraw");
  return spec.gmraw ? { gmraw: spec.gmraw } : { from: spec.from! };
}

/**
 * The id a mail without a Message-ID is sent under: a hash of its raw source (the same bytes in
 * every mailbox generation) — never its UID, which a new UIDVALIDITY renumbers (a changed id would
 * be a new row on the server), and never its sender, instant and subject alone, which two distinct
 * mails can share (one would overwrite the other in pending and on the server).
 */
export function fallbackMessageId(source: Buffer): string {
  return `nomid-${createHash("sha256").update(source).digest("hex").slice(0, 32)}`;
}

/**
 * The mails among `uids` whose subject `spec.wantSubject` accepts, built through the source's mail
 * cache (a body is downloaded only when the cache lacks it; written to the cache once complete, so
 * a failed run caches nothing half-built). `attachmentsFor` says whether a downloaded mail's PDFs
 * are read (a window read skips a mail outside the window). Runs inside All Mail. `keep` is NOT
 * applied here. Returns the mails by UID and the UIDs downloaded now.
 */
export async function archiveUids(
  client: ImapFlow,
  uids: readonly number[],
  spec: ArchiveSpec,
  cache: MailCache,
  inbox: InboxRef,
  attachmentsFor: (mail: ArchivedMail) => boolean
): Promise<{ built: Map<number, ArchivedMail>; downloaded: Set<number> }> {
  const built = new Map<number, ArchivedMail>();
  const downloaded = new Set<number>();
  if (uids.length === 0) return { built, downloaded };
  const wantsAttachments = spec.pdfAttachment != null;
  const pdfParts: { mail: ArchivedMail; uid: number; part: string; filename: string }[] = [];
  const uidValidity = client.mailbox ? `${inbox.address}:${client.mailbox.uidValidity}` : undefined;
  const toDownload: { uid: number; id: string }[] = [];
  for await (const msg of client.fetch([...uids], { envelope: true, uid: true }, { uid: true })) {
    if (!spec.wantSubject(String(msg.envelope?.subject ?? "").trim())) continue;
    const id = MailCache.entryId(msg.envelope?.messageId, uidValidity, msg.uid);
    const cached = cache.read<ArchivedMail>(id, wantsAttachments, spec.link != null);
    if (cached) built.set(msg.uid, cached);
    else toDownload.push({ uid: msg.uid, id });
  }
  if (toDownload.length === 0) return { built, downloaded };
  for await (const msg of client.fetch(
    toDownload.map((d) => d.uid),
    { envelope: true, source: true, uid: true, bodyStructure: true },
    { uid: true }
  )) {
    const subject = String(msg.envelope?.subject ?? "").trim();
    const date = msg.envelope?.date;
    if (!date) throw new Error(`mail ${msg.uid} «${subject}» has no date`);
    if (!msg.source) throw new Error(`mail ${msg.uid} «${subject}» came without its source`);
    const from = String(msg.envelope?.from?.[0]?.address ?? "");
    const mail: ArchivedMail = {
      message_id: String(msg.envelope?.messageId ?? fallbackMessageId(msg.source)),
      sent_at_chile: chileClock.format(date).replace(",", ""),
      from,
      ...(msg.envelope?.from?.[0]?.name ? { from_name: String(msg.envelope.from[0].name) } : {}),
      subject,
      text: decodedBodyText(msg.source),
      ...(spec.link ? { links: decodedBodyLinks(msg.source).filter(spec.link) } : {}),
    };
    built.set(msg.uid, mail);
    // A mail whose attachments are not read now has none in its entry, which reads as missing
    // when a later read wants them.
    if (spec.pdfAttachment && attachmentsFor(mail)) {
      mail.attachments = [];
      for (const a of pdfAttachmentsFromStructure(msg.bodyStructure)) {
        if (spec.pdfAttachment(a.filename)) pdfParts.push({ mail, uid: msg.uid, part: a.part, filename: a.filename });
      }
    }
  }
  // Downloaded once the fetch stream is done (a download inside it would wait on the stream).
  for (const a of pdfParts) {
    const { bytes } = await downloadPart(client, a.uid, a.part);
    const dir = path.join(resolveCfraserDir(), spec.dir, "attachments");
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    // Named by the mail's id, not its UID: the same mail read under another UIDVALIDITY keeps its file.
    const tag = createHash("sha1").update(a.mail.message_id).digest("hex").slice(0, 12);
    const file = path.join(dir, `${a.mail.sent_at_chile.slice(0, 10)}-${tag}-${safeAttachmentName(a.filename, "attachment.pdf")}`);
    writeFileAtomic(file, bytes, 0o600);
    const text = execFileSync("pdftotext", ["-layout", file, "-"], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
    a.mail.attachments!.push({ filename: a.filename, file, text });
  }
  for (const { uid, id } of toDownload) {
    const mail = built.get(uid);
    if (!mail) throw new Error(`mail ${uid} was searched but not fetched`);
    built.set(uid, cache.write(id, mail));
    downloaded.add(uid);
  }
  return { built, downloaded };
}

/**
 * Stage one sender's mails for a date range as `{message_id, sent_at_chile, from, subject, text}`,
 * oldest first, under `cfraser/<dir>/<fileName>`. Envelopes are read first and only a subject
 * `wantSubject` accepts is downloaded, and only when the source's mail cache (`mailCache.ts`) does
 * not hold it already: the window is searched every run, a body is downloaded once. `keep` may
 * still drop a mail by its text (it runs on cached mails too). `fresh` = mails downloaded this run.
 * The window read of the commands' manual modes; their default run reads mail streams
 * (`mailCursor.ts`).
 */
export async function archiveMails(
  opts: ArchiveSpec & {
    /** The command's one mail session: every archive of a command shares it. */
    session: MailSession;
    fromYmd: string;
    toYmd: string;
    fileName?: string;
  }
): Promise<{ file: string; count: number; fresh: number }> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(opts.fromYmd) || !/^\d{4}-\d{2}-\d{2}$/.test(opts.toYmd)) {
    throw new Error(`--from / --to must be YYYY-MM-DD (got ${opts.fromYmd} / ${opts.toYmd})`);
  }
  logStep(`e-mail — ${opts.label} ${opts.fromYmd} → ${opts.toYmd}`);
  const { mails, fresh } = await readMailWindow(opts.session, opts, opts.fromYmd, opts.toYmd);
  const dir = ensureDir(path.join(resolveCfraserDir(), opts.dir));
  const file = path.join(dir, opts.fileName ?? `${opts.fromYmd}_${opts.toYmd}.json`);
  fs.writeFileSync(file, `${JSON.stringify(mails, null, 2)}\n`);
  log(`e-mail: ${mails.length} mail(s) → ${file}`);
  return { file, count: mails.length, fresh };
}

/** The open mailbox's UIDVALIDITY (a string: imapflow hands it as a bigint) and UIDNEXT. */
export type MailboxSnapshot = { uidValidity: string; uidNext: number };

/**
 * Both are required: a stream's cursor starts at UIDNEXT − 1, and a cursor at 0 would stage every
 * mail the sender ever sent on the next run.
 */
/** UIDs named in one FETCH: a server cuts a longer command line. */
const FETCH_UIDS = 500;

/** `client.fetch` over any number of UIDs: a first read lists years of them. */
export async function* fetchUids(client: ImapFlow, uids: readonly number[], query: FetchQueryObject): AsyncGenerator<FetchMessageObject> {
  for (let i = 0; i < uids.length; i += FETCH_UIDS) yield* client.fetch(uids.slice(i, i + FETCH_UIDS), query, { uid: true });
}

export function mailboxSnapshot(client: ImapFlow): MailboxSnapshot {
  const box = client.mailbox;
  if (!box || box.uidValidity == null) throw new Error("the mailbox reports no UIDVALIDITY");
  const next = Number(box.uidNext);
  if (!Number.isInteger(next) || next < 1) throw new Error(`the mailbox reports no UIDNEXT (${String(box.uidNext)})`);
  return { uidValidity: String(box.uidValidity), uidNext: next };
}

/**
 * One inbox's mails of the window (sent on `fromYmd`..`toYmd`, Chile day), `keep` applied, oldest
 * first, and the ids of those downloaded now. Runs inside All Mail. `uids` is what the search
 * returned (a stream's bootstrap starts its cursor from them).
 */
export async function readInboxWindow(
  client: ImapFlow,
  inbox: InboxRef,
  spec: ArchiveSpec,
  cache: MailCache,
  fromYmd: string,
  toYmd: string
): Promise<{ mails: ArchivedMail[]; downloaded: Set<string>; uids: number[] }> {
  const inWindow = (mail: ArchivedMail) => mail.sent_at_chile.slice(0, 10) >= fromYmd && mail.sent_at_chile.slice(0, 10) <= toYmd;
  // A day either side: SINCE / BEFORE are evaluated on the account's own clock.
  const since = new Date(`${fromYmd}T00:00:00Z`);
  const before = new Date(`${toYmd}T00:00:00Z`);
  before.setUTCDate(before.getUTCDate() + 2);
  const uids = await searchMailSince(client, archiveQuery(spec), since, before);
  const { built, downloaded } = await archiveUids(client, uids, spec, cache, inbox, inWindow);
  // In uid order, as the server lists them, so the stable sort below keeps the order for equal times.
  const staged = [...built.entries()]
    .sort(([a], [b]) => a - b)
    .filter(([, mail]) => inWindow(mail))
    .filter(([, mail]) => !spec.keep || spec.keep(mail));
  return {
    mails: staged.map(([, mail]) => mail).sort(bySentTime),
    // New = downloaded this run AND staged: a mail the window or `keep` drops is no news.
    downloaded: new Set(staged.filter(([uid]) => downloaded.has(uid)).map(([, mail]) => mail.message_id)),
    uids,
  };
}

const bySentTime = (a: ArchivedMail, b: ArchivedMail): number => a.sent_at_chile.localeCompare(b.sent_at_chile);

/** Several inboxes' mails as one list, oldest first: a mail in two of them counts once. */
export function mergeInboxMails(perInbox: readonly (readonly ArchivedMail[])[]): ArchivedMail[] {
  // One inbox is returned as read: two mails that share a Message-ID there were always both kept.
  if (perInbox.length === 1) return [...perInbox[0]!];
  const byId = new Map<string, ArchivedMail>();
  for (const mail of perInbox.flat()) if (!byId.has(mail.message_id)) byId.set(mail.message_id, mail);
  return [...byId.values()].sort(bySentTime);
}

/** The window's mails in every inbox, oldest first, and how many were downloaded now. */
export async function readMailWindow(session: MailSession, spec: ArchiveSpec, fromYmd: string, toYmd: string): Promise<{ mails: ArchivedMail[]; fresh: number }> {
  const cache = new MailCache(spec.dir, spec.label);
  const read = await session.runAll(spec.label, (client, inbox) => withAllMail(client, () => readInboxWindow(client, inbox, spec, cache, fromYmd, toYmd)));
  return { mails: mergeInboxMails(read.map((r) => r.mails)), fresh: new Set(read.flatMap((r) => [...r.downloaded])).size };
}
