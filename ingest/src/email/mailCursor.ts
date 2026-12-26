/**
 * Mail streams: a sender (or Gmail query) read from where the last run stopped, with every new
 * mail staged on disk until the server gives it a final answer. Each inbox has its own cursor; the
 * pending folder is one, keyed by message id, so a mail in two inboxes is staged once.
 *
 * - **The cursor only marks mail as SEEN** (`cfraser/mail-cursor/<stream>@<inbox>.json`, written
 *   temp + rename): All Mail's UIDVALIDITY and the highest UID searched. A run searches `UID <n>:*` with
 *   the stream's query (FROM or X-GM-RAW) and a `SINCE` a few days before the previous search
 *   (`SEARCH_SINCE_MARGIN_DAYS`; the arrival day, so a late mail with an old date is read too). The cursor advances to the mailbox's UIDNEXT − 1 taken BEFORE the search
 *   (or the highest UID the search returned, if higher) once the new mails are in pending — not
 *   when they are sent. The range searched starts one run back (`recheck_from`): a mail Gmail had
 *   not indexed yet when the previous run passed its UID is found by this one; the UIDs the
 *   previous run already took from that range (`seen`) are not staged again.
 * - **Pending** (`cfraser/mail-pending/<stream>/<sha1 of the message id>.json`, one file per mail,
 *   the `ArchivedMail` itself plus when it was first staged): the command sends every pending mail
 *   each run and releases a mail only on a FINAL answer for it (applied, duplicate, a conflict
 *   reported as a step problem, or decoded to null — not a document of this kind). A `retry`, a
 *   decode failure or a server that never answered keep it for the next run. A mail pending more
 *   than `PENDING_LIMIT_DAYS` is listed in `stale` — the command reports it as a step problem;
 *   nothing is ever dropped silently.
 * - **No cursor yet:** the stream has never completed in that inbox, so the full history its source
 *   allows is read (`firstRun.ts`; `fullHistoryDays`), month by month and over several runs if it
 *   takes them (`historyRead.ts`): each month staged as it is read, and the cursor, from that
 *   mailbox, once the last one is. **A new UIDVALIDITY** is no first read: one window read of the
 *   stream's normal window (`bootstrapDays`), then the cursor.
 * - **A dry run** reads the same (the mail cache is a local copy of Gmail and is written as usual)
 *   but writes neither cursor nor pending: it returns what pending would hold.
 *
 * Every stream has its own cursor and pending folder, so two commands reading one sender never
 * share state, and nothing is a shared read-modify-write. The commands' manual modes (`--days=`,
 * `--from= --to=`, `--archive=`) are window reads that touch neither.
 */
import { addDaysIso, chileDayOf } from "nw-tracker-contracts/formats/dates";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ImapFlow } from "imapflow";
import { documentReplayOn } from "../documentReplay/replayMode.js";
import { log, logStep } from "../log.js";
import { ensureDir, resolveCfraserDir, writeFileAtomic } from "../paths.js";
import { pendingPastLimit } from "../pendingLimit.js";
import { mailReadWindowDays, mailSlug } from "./firstRun.js";
import { forgetHistoryProgress, historyMonths, readHistory, retrySkippedMails } from "./historyRead.js";
import type { InboxRef, MailSession } from "./imapSession.js";
import { MailCache } from "./mailCache.js";
import {
  archiveQuery,
  archiveUids,
  failedSearchError,
  mailboxSnapshot,
  mergeInboxMails,
  fetchUids,
  readInboxWindow,
  searchMailSince,
  searchSinceCandidates,
  serverQuery,
  withAllMail,
  type ArchiveSpec,
  type ArchivedMail,
  type MailQuery,
} from "./mailFetcher.js";

export type MailStreamSpec = ArchiveSpec & {
  /** The stream's name: its cursor file and pending folder («payment-receipts/flow»). */
  stream: string;
  /** The stream's normal window, read once more when UIDVALIDITY changed (the cursor's UIDs name nothing any more). */
  bootstrapDays: number;
  /** The source's own bound on its full history, read when there is no cursor; absent: `MAIL_FULL_HISTORY_DAYS`. */
  fullHistoryDays?: number;
};

export type MailCursor = {
  /** The inbox its UIDs belong to; absent in a cursor written when there was one. */
  inbox?: string;
  uid_validity: string;
  /** Every UID up to this one has been searched. */
  last_uid: number;
  /** The next search starts after this UID (the previous run's `last_uid`). */
  recheck_from: number;
  /** UIDs in (`recheck_from`, `last_uid`] the search already returned: never staged again. */
  seen: number[];
  /**
   * When the previous run searched (ISO instant). The next search adds a `SINCE` a few days before
   * it (`SEARCH_SINCE_MARGIN_DAYS`): Gmail answers `UID n:*` with a sender filter by scanning the
   * whole mailbox (51 s for ENEL on 2026-12-02), while `SINCE` lets it look at recent mail only.
   * Absent in a cursor written before it existed: that one run searches without a date.
   */
  searched_at?: string;
};

/**
 * How far before the previous search the next one starts. `SINCE` reads the arrival day, so a mail
 * that arrived after the previous search, or one Gmail had not indexed yet, is inside it; the UIDs
 * still decide what is new. The DST-safe day candidates (`searchSinceCandidates`) step a further
 * one and two days back.
 */
export const SEARCH_SINCE_MARGIN_DAYS = 2;

export type PendingMail = {
  /** The mail's message id (the pending key). */
  id: string;
  /** When it was first staged (ISO instant). */
  staged_at: string;
  /**
   * Staged by a first read and already older than the stream's normal window: years of layouts no
   * decoder knows, and of notices nothing will ever explain. One that gets no final answer is the
   * step's standing notice, never its failure on every run.
   */
  old?: true;
  mail: ArchivedMail;
};

export type MailStreamRead = {
  /** The stream read (its pending folder). */
  stream: string;
  /** Every pending mail of the stream after this read, oldest sent first. */
  pending: PendingMail[];
  /** Mails staged by this read (new since the cursor, or the bootstrap window's). */
  fresh: number;
  bootstrapped: boolean;
  /** Pending mails staged more than `PENDING_LIMIT_DAYS` ago. */
  stale: PendingMail[];
  /** Takes the lines of the old mails ({@link PendingMail.old}) that got no final answer: the step's notice. */
  noteOld: (lines: string[]) => void;
};

/**
 * A command's streams must be distinct as files: two sources whose names slug alike (two senders
 * configured for one provider) would share one cursor and one pending folder, and the second would
 * never bootstrap. Throws naming them.
 */
export function assertDistinctStreams(streams: readonly string[]): void {
  const bySlug = new Map<string, string>();
  for (const s of streams) {
    const prev = bySlug.get(mailSlug(s));
    if (prev != null) throw new Error(`mail streams «${prev}» and «${s}» share one cursor and pending folder (${mailSlug(s)}): give each source its own name`);
    bySlug.set(mailSlug(s), s);
  }
}

/** Named by the inbox, never by its place in the config: reordering it must not move a cursor. */
function cursorFile(stream: string, inbox: InboxRef): string {
  return path.join(resolveCfraserDir(), "mail-cursor", `${mailSlug(stream)}@${mailSlug(inbox.address)}.json`);
}

/** The name of a cursor written when there was one inbox. */
function unsuffixedCursorFile(stream: string): string {
  return path.join(resolveCfraserDir(), "mail-cursor", `${mailSlug(stream)}.json`);
}

function pendingDir(stream: string): string {
  return path.join(resolveCfraserDir(), "mail-pending", mailSlug(stream));
}

function pendingFile(stream: string, id: string): string {
  return path.join(pendingDir(stream), `${createHash("sha1").update(id).digest("hex")}.json`);
}

function parseCursorFile(file: string): MailCursor {
  // json-ok: this module wrote the file (writeMailCursor below); every field is checked below, else it throws
  const c = JSON.parse(fs.readFileSync(file, "utf8")) as MailCursor;
  if (
    typeof c.uid_validity !== "string" ||
    !Number.isInteger(c.last_uid) ||
    !Number.isInteger(c.recheck_from) ||
    !Array.isArray(c.seen) ||
    (c.searched_at !== undefined && (typeof c.searched_at !== "string" || Number.isNaN(Date.parse(c.searched_at))))
  ) {
    throw new Error(`${file}: not a mail cursor`);
  }
  return c;
}

/** The unsuffixed file's cursor when it is `inbox`'s: it names it, or names none and `inbox` is first. */
function unsuffixedCursor(stream: string, inbox: InboxRef): MailCursor | null {
  const file = unsuffixedCursorFile(stream);
  if (!fs.existsSync(file)) return null;
  const c = parseCursorFile(file);
  return (c.inbox === undefined ? inbox.first : c.inbox === inbox.address) ? c : null;
}

/** The stream's cursor in `inbox`, or null when it has none there (another inbox's is not its own). */
export function readMailCursor(stream: string, inbox: InboxRef): MailCursor | null {
  const file = cursorFile(stream, inbox);
  if (!fs.existsSync(file)) return unsuffixedCursor(stream, inbox);
  const c = parseCursorFile(file);
  // Two addresses can slug alike: neither may take or overwrite the other's.
  if (c.inbox !== inbox.address) throw new Error(`${file} is the cursor of ${c.inbox ?? "no inbox"}, not ${inbox.address}`);
  return c;
}

function writeMailCursor(stream: string, inbox: InboxRef, c: MailCursor): void {
  const file = cursorFile(stream, inbox);
  ensureDir(path.dirname(file));
  writeFileAtomic(file, `${JSON.stringify({ ...c, inbox: inbox.address } satisfies MailCursor)}\n`);
  // Moved, not copied: left behind, the next first inbox of the config would adopt it.
  if (unsuffixedCursor(stream, inbox)) fs.rmSync(unsuffixedCursorFile(stream));
}

/** The stream's pending mails, oldest sent first. */
export function listPendingMails(stream: string): PendingMail[] {
  const dir = pendingDir(stream);
  if (!fs.existsSync(dir)) return [];
  const out: PendingMail[] = [];
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    const file = path.join(dir, name);
    // json-ok: pending files are written by stagePending below; the id is checked against the file name
    const p = JSON.parse(fs.readFileSync(file, "utf8")) as PendingMail;
    if (file !== pendingFile(stream, p.id)) throw new Error(`${file} holds ${p.id}`);
    out.push(p);
  }
  return out.sort((a, b) => a.mail.sent_at_chile.localeCompare(b.mail.sent_at_chile) || a.id.localeCompare(b.id));
}

/** Stage `mails` (a mail already pending keeps its first `staged_at`); one sent before `oldBefore` is marked old. */
function stagePending(stream: string, mails: readonly ArchivedMail[], now: Date, oldBefore?: string): void {
  if (mails.length === 0) return;
  ensureDir(pendingDir(stream));
  for (const mail of mails) {
    const file = pendingFile(stream, mail.message_id);
    // json-ok: pending files are written by this function below
    const staged_at = fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, "utf8")) as PendingMail).staged_at : now.toISOString();
    const old = oldBefore !== undefined && mail.sent_at_chile.slice(0, 10) < oldBefore;
    writeFileAtomic(file, `${JSON.stringify({ id: mail.message_id, staged_at, ...(old ? { old } : {}), mail } satisfies PendingMail)}\n`);
  }
}

/** A mail got its final answer: it leaves pending (a dry run never calls this). */
export function releasePendingMails(stream: string, ids: Iterable<string>): void {
  for (const id of ids) fs.rmSync(pendingFile(stream, id), { force: true });
}

/** The UIDs to stage from a cursor search: past the cursor, or in the recheck range and not seen before. */
export function newUidsSinceCursor(found: readonly number[], cursor: MailCursor): number[] {
  const seen = new Set(cursor.seen);
  return found.filter((u) => u > cursor.last_uid || (u > cursor.recheck_from && !seen.has(u))).sort((a, b) => a - b);
}

/**
 * Search `UID <from+1>:*` with the stream's query, from `since` when given. A failed search
 * (imapflow answers `false`) throws: it must never read as «nothing new». `n:*` past the end
 * returns the last message, so only UIDs above `from` are kept. With `since`, the day is tried as
 * the DST-safe candidates (`searchSinceCandidates`): Gmail answers nothing at all for a `SINCE` on a
 * DST transition day, and two consecutive days cannot both be one, so an empty answer is asked
 * again from the next candidate before it counts as «nothing new».
 */
export async function searchUidsAfter(client: ImapFlow, query: MailQuery, from: number, since: Date | null): Promise<number[]> {
  const uid = `${from + 1}:*`;
  const asked = serverQuery(client, query);
  const attempts = since ? searchSinceCandidates(since).map((day) => ({ ...asked, uid, since: day })) : [{ ...asked, uid }];
  for (const criteria of attempts) {
    const found = await client.search(criteria, { uid: true });
    if (!Array.isArray(found)) throw failedSearchError(client, `${JSON.stringify(query)} after UID ${from}`);
    const kept = found.filter((u) => u > from);
    if (kept.length > 0) return kept;
  }
  return [];
}

/** The `SINCE` day of a cursor's next search, or null for a cursor that never recorded its search. */
export function cursorSearchSince(cursor: MailCursor): Date | null {
  if (!cursor.searched_at) return null;
  return new Date(Date.parse(cursor.searched_at) - SEARCH_SINCE_MARGIN_DAYS * 86_400_000);
}

/** `next`: null while a first read is not over. */
type InboxRead = { inbox: InboxRef; fresh: ArchivedMail[]; next: MailCursor | null; bootstrapped: boolean };

/** What a stream's reads of one command share. `history`: the mails first reads staged, by id. */
type StreamReadContext = { session: MailSession; cache: MailCache; now: Date; today: string; dryRun: boolean; history: Map<string, ArchivedMail> };

/** The mails of `uids` the stream takes, staged unless it is a dry run. */
async function stageUids(client: ImapFlow, inbox: InboxRef, spec: MailStreamSpec, ctx: StreamReadContext, uids: readonly number[]): Promise<void> {
  const { built } = await archiveUids(client, uids, spec, ctx.cache, inbox, () => true);
  const mails = [...built.values()].filter((mail) => !spec.keep || spec.keep(mail));
  if (!ctx.dryRun) stagePending(spec.stream, mails, ctx.now, addDaysIso(ctx.today, -spec.bootstrapDays));
  for (const mail of mails) ctx.history.set(mail.message_id, mail);
}

/** A stream's first read of an inbox, or the part of it this run has time for. */
async function readInboxHistory(client: ImapFlow, inbox: InboxRef, spec: MailStreamSpec, ctx: StreamReadContext, days: number): Promise<MailCursor | null> {
  const box = mailboxSnapshot(client);
  const uids: number[] = [];
  const read = await readHistory({
    client,
    step: spec.stream,
    inbox: inbox.address,
    label: spec.label,
    days,
    now: ctx.now,
    budget: ctx.session.historyBudget,
    persist: !ctx.dryRun,
    box,
    list: async (since) => {
      uids.push(...(await searchMailSince(client, archiveQuery(spec), since)));
      const mails: { uid: number; messageId?: string; subject: string; date: Date }[] = [];
      for await (const msg of fetchUids(client, uids, { envelope: true, uid: true })) {
        const subject = String(msg.envelope?.subject ?? "").trim();
        // One without a date is today's: its own read then says so, and sets it aside.
        if (spec.wantSubject(subject)) mails.push({ uid: msg.uid, messageId: msg.envelope?.messageId, subject, date: msg.envelope?.date ?? ctx.now });
      }
      return mails;
    },
    read: (mails) => stageUids(client, inbox, spec, ctx, mails.map((m) => m.uid)),
  });
  ctx.session.noteHistory(spec.stream, inbox.address, read, true);
  if (!read.finished) return null;
  const last = Math.max(box.uidNext - 1, ...uids);
  return { uid_validity: box.uidValidity, last_uid: last, recheck_from: last, seen: [], searched_at: ctx.now.toISOString() };
}

/** One inbox's new mails since its cursor, or its bootstrap window, and where the cursor goes next. */
async function readInboxStream(client: ImapFlow, inbox: InboxRef, spec: MailStreamSpec, ctx: StreamReadContext): Promise<InboxRead> {
  const { cache, now, today } = ctx;
  const cursor = readMailCursor(spec.stream, inbox);
  return withAllMail(client, async () => {
    const history = mailReadWindowDays({ neverCompleted: true, fullHistoryDays: spec.fullHistoryDays, normalDays: spec.bootstrapDays });
    if (cursor == null) {
      logStep(`e-mail — ${spec.label}: no cursor yet (first read of this inbox: its full history)`);
      return { inbox, fresh: [], next: await readInboxHistory(client, inbox, spec, ctx, history), bootstrapped: true };
    }
    const months = historyMonths(history, now);
    ctx.session.noteHistory(spec.stream, inbox.address, { done: months, total: months }, false);
    const box = mailboxSnapshot(client);
    if (!ctx.dryRun) {
      await retrySkippedMails({ client, step: spec.stream, inbox: inbox.address, now, uidValidity: () => box.uidValidity, read: (uid) => stageUids(client, inbox, spec, ctx, [uid]) });
    }
    if (box.uidValidity !== cursor.uid_validity) {
      const fromYmd = addDaysIso(today, -mailReadWindowDays({ neverCompleted: false, normalDays: spec.bootstrapDays }));
      logStep(`e-mail — ${spec.label}: UIDVALIDITY changed, reading ${fromYmd} → ${today} once`);
      const { mails, uids } = await readInboxWindow(client, inbox, spec, cache, fromYmd, today);
      const last = Math.max(box.uidNext - 1, ...uids);
      return { inbox, fresh: mails, next: { uid_validity: box.uidValidity, last_uid: last, recheck_from: last, seen: [], searched_at: now.toISOString() }, bootstrapped: true };
    }
    logStep(`e-mail — ${spec.label} after UID ${cursor.recheck_from}${cursor.searched_at ? ` (arrived since ${cursorSearchSince(cursor)!.toISOString().slice(0, 10)})` : ""}`);
    const found = await searchUidsAfter(client, archiveQuery(spec), cursor.recheck_from, cursorSearchSince(cursor));
    const { built } = await archiveUids(client, newUidsSinceCursor(found, cursor), spec, cache, inbox, () => true);
    const fresh = [...built.entries()]
      .sort(([a], [b]) => a - b)
      .map(([, mail]) => mail)
      .filter((mail) => !spec.keep || spec.keep(mail));
    const next = {
      uid_validity: box.uidValidity,
      last_uid: Math.max(cursor.last_uid, box.uidNext - 1, ...found),
      recheck_from: cursor.last_uid,
      seen: found.filter((u) => u > cursor.last_uid),
      searched_at: now.toISOString(),
    };
    return { inbox, fresh, next, bootstrapped: false };
  });
}

/**
 * Read the stream in every inbox: new mails since each cursor (or the bootstrap window) staged in
 * pending, the cursors advanced, and every pending mail returned. A dry run writes neither cursor nor
 * pending.
 */
export async function readMailStream(
  session: MailSession,
  spec: MailStreamSpec,
  opts: { dryRun: boolean; now?: Date; todayYmd?: string }
): Promise<MailStreamRead> {
  const now = opts.now ?? new Date();
  const today = opts.todayYmd ?? chileDayOf(now);
  const cache = new MailCache(spec.dir, spec.label);
  if (documentReplayOn()) return replayMailStream(session, spec, cache, { dryRun: opts.dryRun, now, today });
  // What a first read staged is kept across a rerun after a dropped connection, which goes on from there.
  const ctx: StreamReadContext = { session, cache, now, today, dryRun: opts.dryRun, history: new Map() };
  const reads = await session.runAll(spec.label, (client, inbox) => readInboxStream(client, inbox, spec, ctx));
  cache.prune();
  const fresh = mergeInboxMails(ctx.history.size > 0 ? [...reads.map((r) => r.fresh), [...ctx.history.values()]] : reads.map((r) => r.fresh));
  const bootstrapped = reads.some((r) => r.bootstrapped);

  if (!opts.dryRun) {
    // Pending first, then the cursors: a run that dies between them reads the same mails again
    // (pending is keyed by message id, so staging twice is harmless).
    stagePending(spec.stream, fresh.filter((mail) => !ctx.history.has(mail.message_id)), now);
    for (const r of reads) {
      if (!r.next) continue;
      writeMailCursor(spec.stream, r.inbox, r.next);
      forgetHistoryProgress(spec.stream, r.inbox.address);
    }
    session.noteOldMail(spec.stream, spec.label, []);
  }
  const onDisk = listPendingMails(spec.stream);
  const pending = opts.dryRun ? mergePending(onDisk, fresh, now) : onDisk;
  const stale = pending.filter((p) => pendingPastLimit(p.staged_at, now));
  log(`e-mail: ${spec.label} — ${fresh.length} new mail(s), ${pending.length} pending${opts.dryRun ? " (dry run: nothing staged)" : ""}`);
  return { stream: spec.stream, pending, fresh: fresh.length, bootstrapped, stale, noteOld: (lines) => session.noteOldMail(spec.stream, spec.label, lines) };
}

/**
 * A document replay's read: the mails another installation cached for this stream, staged as its
 * first read staged them. An entry staged leaves the cache (the replay's own copy), so the next
 * read finds only what was put there since, as a cursor does.
 */
function replayMailStream(
  session: MailSession,
  spec: MailStreamSpec,
  cache: MailCache,
  o: { dryRun: boolean; now: Date; today: string }
): MailStreamRead {
  const stored = cache.stored<ArchivedMail>();
  const fresh = stored.map((s) => s.mail).filter((mail) => spec.wantSubject(mail.subject) && (!spec.keep || spec.keep(mail)));
  if (!o.dryRun) {
    stagePending(spec.stream, fresh, o.now, addDaysIso(o.today, -spec.bootstrapDays));
    for (const s of stored) fs.rmSync(s.file);
  }
  const onDisk = listPendingMails(spec.stream);
  const pending = o.dryRun ? mergePending(onDisk, fresh, o.now) : onDisk;
  log(`e-mail: ${spec.label} — document replay: ${fresh.length} cached mail(s), ${pending.length} pending`);
  return {
    stream: spec.stream,
    pending,
    fresh: fresh.length,
    bootstrapped: fresh.length > 0,
    stale: pending.filter((p) => pendingPastLimit(p.staged_at, o.now)),
    noteOld: (lines) => session.noteOldMail(spec.stream, spec.label, lines),
  };
}

function mergePending(onDisk: readonly PendingMail[], fresh: readonly ArchivedMail[], now: Date): PendingMail[] {
  const byId = new Map(onDisk.map((p) => [p.id, p]));
  for (const mail of fresh) if (!byId.has(mail.message_id)) byId.set(mail.message_id, { id: mail.message_id, staged_at: now.toISOString(), mail });
  return [...byId.values()].sort((a, b) => a.mail.sent_at_chile.localeCompare(b.mail.sent_at_chile) || a.id.localeCompare(b.id));
}

/** The step problem for a stale pending mail. */
export function stalePendingProblem(spec: Pick<MailStreamSpec, "label" | "stream">, p: PendingMail): string {
  return (
    `${spec.label}: mail «${p.mail.subject}» of ${p.mail.sent_at_chile} pending since ${p.staged_at.slice(0, 10)} with no final answer from the server ` +
    `(once settled by hand: npm run mail:pending -w nw-tracker-ingest -- --release --stream=${spec.stream} --id='${p.id}' --reason=…)`
  );
}

/** Where releases by hand are logged (one JSON line each), beside the pending folders, never in one. */
export function releasedByHandLogFile(): string {
  return path.join(resolveCfraserDir(), "mail-pending-released.jsonl");
}

/** Every stream with a pending folder (its slug: `listPendingMails` takes it as the stream). */
export function listPendingStreams(): string[] {
  const dir = path.join(resolveCfraserDir(), "mail-pending");
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();
}

/**
 * A person settles a pending mail that will never get a final answer (a decoder that cannot read
 * it, an order no store mail will ever file): it leaves pending, and the release is logged with its
 * reason and the mail itself in `mail-pending-released.jsonl`. Throws when the mail is not pending
 * or the reason is empty.
 */
export function releasePendingMailByHand(stream: string, id: string, reason: string, now: Date = new Date()): PendingMail {
  if (reason.trim().length === 0) throw new Error("a release by hand needs a reason");
  const p = listPendingMails(stream).find((x) => x.id === id);
  if (!p) throw new Error(`no pending mail ${id} in stream ${stream}`);
  fs.appendFileSync(releasedByHandLogFile(), `${JSON.stringify({ released_at: now.toISOString(), stream: mailSlug(stream), reason: reason.trim(), ...p })}\n`);
  releasePendingMails(stream, [id]);
  return p;
}
