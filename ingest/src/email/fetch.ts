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
 * has one job: get the metadata out of Gmail and onto disk.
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
import { withImapSession } from "./imapSession.js";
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
  /** Highest INTERNALDATE already scanned, ISO. Only newer mail is fetched next time. */
  last_seen_at: string | null;
  updated_at: string;
};

/** No file is «nothing scanned yet»; a corrupt one throws — read as none, the whole window is scanned again. */
export function readBrokerEmailState(): BrokerEmailState | null {
  return readJsonStateFile(resolveBrokerEmailStatePath()) as BrokerEmailState | null;
}

export function writeBrokerEmailState(lastSeenAt: string, nowIso: string): void {
  fs.writeFileSync(
    resolveBrokerEmailStatePath(),
    `${JSON.stringify({ last_seen_at: lastSeenAt, updated_at: nowIso }, null, 2)}\n`,
  );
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
export async function searchBrokerEmails(client: ImapFlow, since: Date): Promise<FetchedEmail[]> {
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
        message_id: String(envelope.messageId ?? msg.uid),
        sender,
        subject: String(envelope.subject ?? ""),
        snippet: mimeBodyToText(bodyPart ? bodyPart.toString("utf8") : ""),
        date: (envelope.date ?? new Date()).toISOString(),
      });
    }
  });
  return emails;
}

/**
 * Fetch broker mail newer than the watermark.
 *
 * `sinceDays` is a floor for the very first run (no watermark yet) so it does not walk years of
 * archive; afterwards the watermark is what bounds it.
 */
export async function fetchBrokerEmails(opts?: {
  sinceDays?: number;
  markSeen?: boolean;
}): Promise<{ emails: FetchedEmail[]; file: string | null; newestAt: string | null }> {
  const state = readBrokerEmailState();

  // An explicit --since overrides the watermark: it is how you re-read a window after changing
  // the parser, which is otherwise impossible once the watermark has moved past it.
  const explicitSince = opts?.sinceDays != null;
  const sinceDays = opts?.sinceDays ?? 7;
  const floor = new Date(Date.now() - sinceDays * 86_400_000);
  const since = !explicitSince && state?.last_seen_at ? new Date(state.last_seen_at) : floor;

  logStep(`e-mail — fetching broker mail since ${since.toISOString()}`);
  const emails: FetchedEmail[] = [];
  await withImapSession("broker mail", async (client) => {
    // A rerun after a dropped connection reads the whole window again.
    emails.length = 0;
    emails.push(...(await searchBrokerEmails(client, since)));
  });

  // IMAP `SINCE` is day-granular: the search returns the watermark message's entire day, so
  // without this every poll re-stages the newest message of the previous scan and it lands in
  // two scan files. The importers collapse by Message-ID anyway; this keeps the staged corpus
  // honest. Only applied when the watermark drove the search — an explicit --since is a
  // deliberate re-read of the whole window.
  const fetched = emails.length;
  const watermarkMs = !explicitSince && state?.last_seen_at ? since.getTime() : null;
  const fresh =
    watermarkMs == null ? emails : emails.filter((e) => new Date(e.date).getTime() > watermarkMs);
  emails.length = 0;
  emails.push(...fresh);
  emails.sort((a, b) => a.date.localeCompare(b.date));
  const newestAt = emails.length > 0 ? emails[emails.length - 1]!.date : null;
  log(
    `e-mail: ${emails.length} broker message(s)` +
      (fetched !== emails.length ? ` (${fetched - emails.length} already staged, skipped)` : "")
  );

  if (emails.length === 0) return { emails, file: null, newestAt: null };

  const dir = ensureDir(resolveBrokerEmailDir());
  const stamp = newestAt!.replace(/[:.]/g, "-");
  const file = path.join(dir, `scan-${stamp}.json`);
  fs.writeFileSync(file, JSON.stringify(emails, null, 2));
  log(`e-mail: → ${file}`);

  // The watermark advances only once the scan is safely on disk.
  if (opts?.markSeen !== false) writeBrokerEmailState(newestAt!, new Date().toISOString());

  return { emails, file, newestAt };
}
