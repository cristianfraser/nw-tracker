/**
 * Fetch broker notification e-mails over IMAP.
 *
 * This is the cheap change detector the rest of the pipeline hangs off: reading mail costs no
 * bank session, no 2FA and no reputation, so it runs first and decides whether any browser
 * needs to open at all.
 *
 * It deliberately only fetches ENVELOPES plus the short text preview — never attachments, and
 * never the full HTML body (~30KB of table markup per message carrying nothing the subject
 * lacks). Classification happens on the nw-tracker side (`brokerEmailParse.ts`), so this file
 * has one job: get the metadata out of the inboxes and onto disk.
 *
 * Auth is an app password in the macOS Keychain, same as the bank logins. It is read at use and
 * never logged or written to disk.
 */
import fs from "node:fs";
import path from "node:path";
import type { ImapFlow } from "imapflow";
import { ensureDir, resolveCfraserDir } from "../paths.js";
import { log, logStep } from "../log.js";
import { readJsonStateFile } from "../stateFile.js";
import { BROKER_MAIL_STEP, mailReadWindowDays, mailStepCompleted, markMailStepCompleted, settleMailFirstRunState } from "./firstRun.js";
import type { InboxRef, MailSession } from "./imapSession.js";
import { searchMailSince, withAllMail } from "./mailFetcher.js";
import { mimeBodyToText } from "./mime.js";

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
  /** First ~400 chars of the text body — where Racional prints units and price. */
  snippet: string;
  date: string;
};

/**
 * Every broker sender's mail from `since` (DST-safe, day-granular), read in All Mail: ONE search
 * for all senders (`OR FROM … FROM …`), since they share one watermark; each mail is attributed by
 * its own From.
 */
export async function searchBrokerEmails(client: ImapFlow, since: Date, address: string): Promise<FetchedEmail[]> {
  const emails: FetchedEmail[] = [];
  await withAllMail(client, async () => {
    const uids = await searchMailSince(client, { or: BROKER_EMAIL_SENDERS.map((from) => ({ from })) }, since);
    if (uids.length === 0) return;
    for await (const msg of client.fetch(uids, { envelope: true, bodyParts: ["text"] }, { uid: true })) {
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
        snippet: mimeBodyToText(bodyPart ? bodyPart.toString("utf8") : ""),
        date: (envelope.date ?? new Date()).toISOString(),
      });
    }
  });
  return emails;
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
 * An inbox with no watermark is read by `firstRun.ts`'s rule: its full history while the step has
 * never completed there, the last `BROKER_MAIL_NORMAL_DAYS` after that. `sinceDays` names the
 * window by hand, for every inbox.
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
  const floorOf = (address: string): Date => {
    const days = mailReadWindowDays({ explicitDays: opts?.sinceDays, neverCompleted: !mailStepCompleted(BROKER_MAIL_STEP, address, inboxes), normalDays: BROKER_MAIL_NORMAL_DAYS });
    return new Date(Date.now() - days * 86_400_000);
  };

  // Each inbox has its own watermark: one left out of a run (`MailSession`) reads its mail next time.
  const newest: Record<string, string> = {};
  const byId = new Map<string, FetchedEmail>();
  let fetched = 0;
  const reads = await session.runAll("broker mail", async (client, inbox) => {
    const watermark = explicitSince ? null : brokerEmailWatermark(inbox);
    const since = watermark ? new Date(watermark) : floorOf(inbox.address);
    logStep(`e-mail — fetching broker mail since ${since.toISOString()}`);
    const found = await searchBrokerEmails(client, since, inbox.address);
    // IMAP `SINCE` is day-granular: the search returns the watermark message's entire day, so
    // without this every poll re-stages the newest message of the previous scan and it lands in
    // two scan files. The importers collapse by Message-ID anyway; this keeps the staged corpus
    // honest. Only applied when the watermark drove the search — an explicit --since is a
    // deliberate re-read of the whole window.
    return { inbox, found: found.length, emails: unseenBrokerEmails(found, watermark ? since : null) };
  });
  for (const r of reads) {
    fetched += r.found;
    // An inbox with nothing new keeps its date (a one-inbox file's is written under its address).
    const seen = r.emails[r.emails.length - 1]?.date ?? brokerEmailWatermark(r.inbox);
    if (seen) newest[r.inbox.address] = seen;
    for (const e of r.emails) if (!byId.has(e.message_id)) byId.set(e.message_id, e);
  }
  const emails = unseenBrokerEmails([...byId.values()], null);
  const newestAt = emails.length > 0 ? emails[emails.length - 1]!.date : null;
  log(
    `e-mail: ${emails.length} broker message(s)` +
      (fetched !== emails.length ? ` (${fetched - emails.length} already staged, skipped)` : "")
  );

  // The inboxes read are completed whatever they held: one with no broker mail is not read from the start again.
  const completed = (): void => {
    if (markSeen) for (const r of reads) markMailStepCompleted(BROKER_MAIL_STEP, r.inbox.address);
  };
  if (emails.length === 0) {
    completed();
    return { emails, file: null, newestAt: null };
  }

  const dir = ensureDir(resolveBrokerEmailDir());
  const stamp = newestAt!.replace(/[:.]/g, "-");
  const file = path.join(dir, `scan-${stamp}.json`);
  fs.writeFileSync(file, JSON.stringify(emails, null, 2));
  log(`e-mail: → ${file}`);

  // The watermark advances only once the scan is safely on disk.
  if (markSeen) writeBrokerEmailState(newest, new Date().toISOString(), reads.find((r) => r.inbox.first)?.inbox.address);
  completed();

  return { emails, file, newestAt };
}
