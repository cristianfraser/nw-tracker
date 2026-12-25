/**
 * Fetch broker notification e-mails over IMAP.
 *
 * This is the cheap change detector the rest of the pipeline hangs off: reading mail costs no
 * bank session, no 2FA and no reputation, so it runs first and decides whether any browser
 * needs to open at all.
 *
 * It stages the envelope and the whole text of the body, never an attachment: the text was once cut
 * at 2 400 characters, and a mail whose style sheet or links came first lost its amount. A mail
 * staged cut is read whole by `fetch:emails -- --since=<days>`; the importers keep the fuller copy.
 * Classification happens on the nw-tracker side (`brokerEmailParse.ts`), so this file
 * has one job: get the metadata out of the inboxes and onto disk.
 *
 * Auth is an app password in the macOS Keychain, same as the bank logins. It is read at use and
 * never logged or written to disk.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ImapFlow } from "imapflow";
import { ensureDir, resolveCfraserDir } from "../paths.js";
import { log, logStep } from "../log.js";
import { readJsonStateFile } from "../stateFile.js";
import { BROKER_MAIL_STEP, MAIL_FULL_HISTORY_DAYS, mailReadWindowDays, mailStepCompleted, markMailStepCompleted, settleMailFirstRunState } from "./firstRun.js";
import { forgetHistoryProgress, historyMonths, readHistory, retrySkippedMails } from "./historyRead.js";
import type { InboxRef, MailSession } from "./imapSession.js";
import { fetchUids, mailboxSnapshot, searchMailSince, withAllMail } from "./mailFetcher.js";
import { mimeBodyToText, withoutAttachmentParts } from "./mime.js";

/** Senders worth fetching. Newsletters are excluded here so they never reach the classifier. */
export const BROKER_EMAIL_SENDERS = [
  "hola@fintual.com",
  "notificaciones@acciones.fintual.com",
  "racional@racional.cl",
  "notificaciones@notificaciones.racional.cl",
] as const;

/** Where scans are staged for the nw-tracker side to classify. */
export function resolveBrokerEmailDir(): string {
  return path.join(resolveCfraserDir(), "broker-emails");
}

export function resolveBrokerEmailStatePath(): string {
  return path.join(resolveCfraserDir(), ".broker-email-state.json");
}

export type BrokerEmailState = {
  /** Per inbox, the date of the newest mail scanned (ISO). Only newer mail is fetched next time. */
  inboxes: Record<string, string>;
  updated_at: string;
};

/**
 * No file is «nothing scanned yet»; a corrupt one throws — read as none, the whole window is scanned
 * again. A file from when there was one inbox holds its date alone: it is the first inbox's.
 */
export function brokerEmailWatermark(inbox: InboxRef): string | null {
  const state = readJsonStateFile(resolveBrokerEmailStatePath()) as BrokerEmailState | { last_seen_at: string | null } | null;
  if (state === null) return null;
  const own = "inboxes" in state ? state.inboxes[inbox.address] : undefined;
  if (own !== undefined) return own;
  return inbox.first && "last_seen_at" in state ? state.last_seen_at : null;
}

/**
 * A one-inbox file's date is kept until `firstInbox` (the first of the config, when this run read it)
 * has its own: a first run that left it out must not restart it from the floor.
 */
export function writeBrokerEmailState(newest: Readonly<Record<string, string>>, nowIso: string, firstInbox?: string): void {
  const state = readJsonStateFile(resolveBrokerEmailStatePath()) as (Partial<BrokerEmailState> & { last_seen_at?: string | null }) | null;
  const inboxes = { ...state?.inboxes, ...newest };
  const legacy = firstInbox != null && inboxes[firstInbox] != null ? null : state?.last_seen_at;
  const next = { inboxes, updated_at: nowIso, ...(legacy ? { last_seen_at: legacy } : {}) };
  fs.writeFileSync(resolveBrokerEmailStatePath(), `${JSON.stringify(next, null, 2)}\n`);
}

export type FetchedEmail = {
  message_id: string;
  sender: string;
  subject: string;
  /** The whole text of the body, both its copies. Scans staged before 2026-12-24 hold its first 2 400 characters. */
  snippet: string;
  date: string;
};

/**
 * Every broker sender's mail from `since` (DST-safe, day-granular), read in All Mail: ONE search
 * for all senders (`OR FROM … FROM …`), since they share one watermark; each mail is attributed by
 * its own From.
 */
export async function searchBrokerEmails(client: ImapFlow, since: Date, address: string): Promise<FetchedEmail[]> {
  return withAllMail(client, async () => readBrokerUids(client, await searchBrokerUids(client, since), address));
}

const searchBrokerUids = (client: ImapFlow, since: Date): Promise<number[]> => searchMailSince(client, { or: BROKER_EMAIL_SENDERS.map((from) => ({ from })) }, since);

/** The mails of `uids`, inside All Mail. */
async function readBrokerUids(client: ImapFlow, uids: readonly number[], address: string): Promise<FetchedEmail[]> {
  const emails: FetchedEmail[] = [];
  if (uids.length === 0) return emails;
  for await (const msg of client.fetch([...uids], { envelope: true, bodyParts: ["text"] }, { uid: true })) {
    const envelope = msg.envelope;
    if (!envelope) continue;
    const sender = envelope.from?.[0]?.address;
    if (!sender) throw new Error(`broker mail ${msg.uid} «${String(envelope.subject ?? "")}» has no From address`);
    const bodyPart = msg.bodyParts?.get("text");
    emails.push({
      // A UID names a mail in one inbox only.
      message_id: String(envelope.messageId ?? `uid-${msg.uid}-${address}`),
      sender,
      subject: String(envelope.subject ?? ""),
      snippet: mimeBodyToText(withoutAttachmentParts(bodyPart ? bodyPart.toString("utf8") : ""), Number.POSITIVE_INFINITY),
      date: (envelope.date ?? new Date()).toISOString(),
    });
  }
  return emails;
}

/**
 * A first read's scan, one file per batch and named by the mails in it: another inbox's scan may end
 * at the same instant, and the same batch read again must be the same file.
 */
function writeHistoryScan(emails: readonly FetchedEmail[]): void {
  if (emails.length === 0) return;
  const sorted = unseenBrokerEmails(emails, null);
  const tag = createHash("sha1").update(sorted.map((e) => e.message_id).join("\n")).digest("hex").slice(0, 10);
  const file = path.join(ensureDir(resolveBrokerEmailDir()), `scan-${sorted.at(-1)!.date.replace(/[:.]/g, "-")}-${tag}.json`);
  fs.writeFileSync(file, JSON.stringify(sorted, null, 2));
}

/** The mails newer than `watermark` (all of them when none drove the search), oldest first. */
export function unseenBrokerEmails(found: readonly FetchedEmail[], watermark: Date | null): FetchedEmail[] {
  return found.filter((e) => watermark == null || new Date(e.date).getTime() > watermark.getTime()).sort((a, b) => a.date.localeCompare(b.date));
}

/** The window of an inbox that has completed a read and holds no watermark (no broker mail there yet). */
const BROKER_MAIL_NORMAL_DAYS = 7;

/**
 * Fetch broker mail newer than the watermark.
 *
 * An inbox is read by `firstRun.ts`'s rule: its full history, in pieces (`historyRead.ts`), until the
 * step has completed there; after that from its watermark, or the last `BROKER_MAIL_NORMAL_DAYS`
 * while it has none. `sinceDays` names the window by hand, for every inbox, and completes nothing.
 */
export async function fetchBrokerEmails(session: MailSession, opts?: {
  sinceDays?: number;
  markSeen?: boolean;
}): Promise<{ emails: FetchedEmail[]; file: string | null; newestAt: string | null }> {
  // An explicit --since overrides the watermark: it is how you re-read a window after changing
  // the parser, which is otherwise impossible once the watermark has moved past it.
  const explicitSince = opts?.sinceDays != null;
  const markSeen = opts?.markSeen !== false;
  const inboxes = session.addresses();
  if (markSeen) settleMailFirstRunState(inboxes);
  const daysOf = (neverCompleted: boolean): number => mailReadWindowDays({ explicitDays: opts?.sinceDays, neverCompleted, normalDays: BROKER_MAIL_NORMAL_DAYS });
  const now = new Date();
  // What first reads staged, by id: kept across a rerun after a dropped connection, which goes on from there.
  const history = new Map<string, FetchedEmail>();
  const stageHistory = async (client: ImapFlow, uids: readonly number[], address: string): Promise<void> => {
    const emails = await readBrokerUids(client, uids, address);
    writeHistoryScan(emails);
    for (const e of emails) history.set(e.message_id, e);
  };
  /** The first read of an inbox, or the part this run has time for: the date of its newest mail once it is over. */
  const readFirst = (client: ImapFlow, address: string): Promise<{ finished: boolean; newest?: string }> =>
    withAllMail(client, async () => {
      const read = await readHistory({
        client,
        step: BROKER_MAIL_STEP,
        inbox: address,
        label: "broker mail",
        days: daysOf(true),
        now,
        budget: session.historyBudget,
        persist: markSeen,
        box: mailboxSnapshot(client),
        list: async (since) => {
          const uids = await searchBrokerUids(client, since);
          const mails: { uid: number; messageId?: string; subject: string; date: Date }[] = [];
          for await (const msg of fetchUids(client, uids, { envelope: true, uid: true })) {
            mails.push({ uid: msg.uid, messageId: msg.envelope?.messageId, subject: String(msg.envelope?.subject ?? ""), date: msg.envelope?.date ?? now });
          }
          return mails;
        },
        read: (mails) => stageHistory(client, mails.map((m) => m.uid), address),
      });
      session.noteHistory(BROKER_MAIL_STEP, address, read, true);
      const dates = read.listed.map((m) => m.date.toISOString()).sort();
      return { finished: read.finished, newest: dates.at(-1) };
    });

  // Each inbox has its own watermark: one left out of a run (`MailSession`) reads its mail next time.
  const newest: Record<string, string> = {};
  const byId = new Map<string, FetchedEmail>();
  let fetched = 0;
  const reads = await session.runAll("broker mail", async (client, inbox) => {
    if (!explicitSince && !mailStepCompleted(BROKER_MAIL_STEP, inbox.address, inboxes)) {
      logStep("e-mail — broker mail: first read of this inbox, its full history");
      return { inbox, found: 0, emails: [], first: await readFirst(client, inbox.address) };
    }
    if (!explicitSince) {
      const months = historyMonths(MAIL_FULL_HISTORY_DAYS, now);
      session.noteHistory(BROKER_MAIL_STEP, inbox.address, { done: months, total: months }, false);
    }
    if (markSeen) {
      await withAllMail(client, () =>
        retrySkippedMails({
          client,
          step: BROKER_MAIL_STEP,
          inbox: inbox.address,
          now,
          uidValidity: () => mailboxSnapshot(client).uidValidity,
          read: (uid) => stageHistory(client, [uid], inbox.address),
        })
      );
    }
    const watermark = explicitSince ? null : brokerEmailWatermark(inbox);
    const since = watermark ? new Date(watermark) : new Date(now.getTime() - daysOf(false) * 86_400_000);
    logStep(`e-mail — fetching broker mail since ${since.toISOString()}`);
    const found = await searchBrokerEmails(client, since, inbox.address);
    // IMAP `SINCE` is day-granular: the search returns the watermark message's entire day, so
    // without this every poll re-stages the newest message of the previous scan and it lands in
    // two scan files. The importers collapse by Message-ID anyway; this keeps the staged corpus
    // honest. Only applied when the watermark drove the search — an explicit --since is a
    // deliberate re-read of the whole window.
    return { inbox, found: found.length, emails: unseenBrokerEmails(found, watermark ? since : null), first: null };
  });
  for (const r of reads) {
    fetched += r.found;
    // An inbox with nothing new keeps its date (a one-inbox file's is written under its address).
    const seen = r.emails[r.emails.length - 1]?.date ?? r.first?.newest ?? brokerEmailWatermark(r.inbox);
    // A first read under way has no watermark: its progress says where it stands.
    if (r.first && !r.first.finished) continue;
    if (seen) newest[r.inbox.address] = seen;
    for (const e of r.emails) if (!byId.has(e.message_id)) byId.set(e.message_id, e);
  }
  const windowed = unseenBrokerEmails([...byId.values()], null);
  const emails = unseenBrokerEmails([...new Map([...history, ...byId]).values()], null);
  const newestAt = emails.length > 0 ? emails[emails.length - 1]!.date : null;
  const repeated = fetched - windowed.length;
  log(`e-mail: ${emails.length} broker message(s)${repeated > 0 ? ` (${repeated} already staged, skipped)` : ""}`);

  let file: string | null = null;
  if (windowed.length > 0) {
    file = path.join(ensureDir(resolveBrokerEmailDir()), `scan-${windowed.at(-1)!.date.replace(/[:.]/g, "-")}.json`);
    fs.writeFileSync(file, JSON.stringify(windowed, null, 2));
    log(`e-mail: → ${file}`);
  }

  if (markSeen) {
    session.noteOldMail(BROKER_MAIL_STEP, "broker mail", []);
    // The watermark advances only once the scans are safely on disk.
    if (emails.length > 0) writeBrokerEmailState(newest, new Date().toISOString(), reads.find((r) => r.inbox.first && r.first?.finished !== false)?.inbox.address);
    for (const r of reads) {
      if (!r.first?.finished) continue;
      markMailStepCompleted(BROKER_MAIL_STEP, r.inbox.address);
      forgetHistoryProgress(BROKER_MAIL_STEP, r.inbox.address);
    }
  }
  return { emails, file, newestAt };
}
