/**
 * A sign-in's second factor mailed to the user: wait for the code mail a request asked for and read
 * its code. Only a mail that arrived AFTER the request (with `slackMs` of slack for clocks) is this
 * run's, and the newest such mail wins (a retry mails a new code). For a service that may re-use a
 * still-valid code without mailing again (`reusedForMs`), once nothing newer has arrived for
 * `REUSED_CODE_ACCEPT_AFTER_MS` the newest code mailed inside that window before the request is
 * taken; a code that has expired after all is rejected by the page, loudly.
 *
 * Every configured inbox is watched at once (`emailConfig.ts`), since the service may mail any of them;
 * the mailbox is opened read-only: nothing is written, marked or moved. Neither the code nor a mail's
 * subject or text (a code may stand in either) is ever logged or put in an error. It is INBOX, not the
 * All Mail the fetchers search: a code mail is read in the seconds after it lands.
 */
import { setTimeout as delay } from "node:timers/promises";
import type { ImapFlow } from "imapflow";
import { loadMailInboxes } from "./emailConfig.js";
import { isImapConnectionError, MailboxUnreadableError } from "./imapErrors.js";
import { inboxConnector, withMailSession, type SessionInbox } from "./imapSession.js";
import { failedSearchError, searchSinceCandidates } from "./mailFetcher.js";
import { mimeBodyToText } from "./mime.js";
import { log } from "../log.js";

/** A mail this much older than the request still counts: clocks, and the request time is taken after the click. */
export const CODE_MAIL_SLACK_MS = 90_000;
export const REUSED_CODE_ACCEPT_AFTER_MS = 30_000;
/** How long the other inboxes get for one last look once one holds the code: the newest is the one typed. */
const LAST_LOOK_MS = 5_000;
/** The newest mails of a search that are looked at: enough that others a loose `sender` matches do not hide the code mail. */
const LAST_MAILS = 20;

type MimeNode = { part?: string; type?: string; encoding?: string; childNodes?: MimeNode[] };

/** The HTML part of a message (else its plain-text part), with its transfer encoding; null for a single-part body. */
export function textPartOf(node: MimeNode): { part: string; encoding: string } | null {
  const leaves: MimeNode[] = [];
  const walk = (n: MimeNode) => (n.childNodes?.length ? n.childNodes.forEach(walk) : leaves.push(n));
  walk(node);
  if (!node.childNodes?.length) return null;
  const pick = leaves.find((l) => /^text\/html$/i.test(l.type ?? "")) ?? leaves.find((l) => /^text\/plain$/i.test(l.type ?? ""));
  return pick?.part ? { part: pick.part, encoding: String(pick.encoding ?? "").toLowerCase() } : null;
}

/** A fetched part as text: base64 decoded here, quoted-printable left to `mimeBodyToText`. */
export function decodeTransfer(body: Buffer, encoding: string): string {
  return encoding === "base64" ? Buffer.from(body.toString("ascii"), "base64").toString("utf8") : body.toString("utf8");
}

export type CodeMail = { subject: string; text: string; receivedAt: Date };

export type CodeMailSpec = {
  /** The sender, as IMAP FROM matches it. */
  sender: string;
  /**
   * The domains (their subdomains too) a mail's From address must be on. IMAP's FROM also matches a display
   * name and a look-alike domain, so a `sender` that is not a whole address needs them.
   */
  senderDomains?: readonly string[];
  /** The code mail's subject (other mails from the sender are ignored). */
  subject: RegExp;
  /** The code in a mail's text (as `mimeBodyToText` renders it), or null when the text is not one. */
  extractCode: (text: string) => string | null;
};

/**
 * Why no code came out of the mail: no code mail arrived in time, one arrived whose code could not
 * be read, or no inbox could be read at all.
 */
export type NoMailedCodeReason = "no_code_mail" | "unreadable_code_mail" | "inboxes_unreadable";

export class NoMailedCodeError extends Error {
  override name = "NoMailedCodeError";
  constructor(
    readonly reason: NoMailedCodeReason,
    message: string,
    options?: { cause?: unknown }
  ) {
    super(message, options);
  }
}

/** The newest code mailed for a request made at `requestedAt`, or null while none has arrived. */
export function pickMailedCode(
  spec: Pick<CodeMailSpec, "subject" | "extractCode">,
  mails: CodeMail[],
  requestedAt: Date,
  slackMs = CODE_MAIL_SLACK_MS
): { code: string; receivedAt: Date } | null {
  const floor = requestedAt.getTime() - slackMs;
  const candidates = mails
    .filter((m) => spec.subject.test(m.subject) && m.receivedAt.getTime() >= floor)
    .sort((a, b) => b.receivedAt.getTime() - a.receivedAt.getTime());
  for (const m of candidates) {
    const code = spec.extractCode(m.text);
    if (code) return { code, receivedAt: m.receivedAt };
  }
  return null;
}

/** What arrived since the request without a code read from it: counts and times, never a mail's words. */
function withoutCode(opts: CodeMailSpec & { label: string }, fresh: readonly CodeMail[], waited: string): NoMailedCodeError {
  const titled = fresh.filter((m) => opts.subject.test(m.subject));
  if (titled.length > 0) {
    const at = titled.map((m) => m.receivedAt.toISOString()).join(", ");
    return new NoMailedCodeError(
      "unreadable_code_mail",
      `${opts.label}: a mail from ${opts.sender} titled as its code mail arrived at ${at}, and no code could be read from it: it is not written the way known here`
    );
  }
  const others = fresh.length > 0 ? ` (${fresh.length} other mail(s) from it did, none titled as a code mail)` : "";
  return new NoMailedCodeError("no_code_mail", `${opts.label}: no code mail from ${opts.sender} arrived within ${waited} of the request${others}`);
}

const onDomain = (address: string, domains: readonly string[]): boolean => {
  const domain = address.slice(address.lastIndexOf("@") + 1).toLowerCase();
  return domains.some((d) => domain === d || domain.endsWith(`.${d}`));
};

/** The sender's last mails around `requestedAt`; the text only of those titled as a code mail and recent enough to be this one. */
async function recentMails(client: ImapFlow, opts: MailedCodeWait, slackMs: number): Promise<CodeMail[]> {
  const oldest = opts.requestedAt.getTime() - Math.max(slackMs, opts.reusedForMs ?? 0);
  let found: number[] = [];
  for (const since of searchSinceCandidates(opts.requestedAt)) {
    const answer = await client.search({ from: opts.sender, since });
    if (!Array.isArray(answer)) throw failedSearchError(client, `of the mails from ${opts.sender}`);
    found = answer;
    if (found.length > 0) break;
  }
  if (found.length === 0) return [];
  // The body part is located through the structure (a multipart container around one
  // base64 HTML part, for ClaveÚnica) and decoded by its own transfer encoding.
  const heads: { seq: number; subject: string; receivedAt: Date; part: string; encoding: string }[] = [];
  for await (const msg of client.fetch(found.slice(-LAST_MAILS), { envelope: true, internalDate: true, bodyStructure: true })) {
    if (opts.senderDomains) {
      const from = msg.envelope?.from ?? [];
      if (from.length !== 1 || !onDomain(from[0]?.address ?? "", opts.senderDomains)) continue;
    }
    const located = msg.bodyStructure ? textPartOf(msg.bodyStructure as MimeNode) : null;
    heads.push({
      seq: msg.seq,
      subject: String(msg.envelope?.subject ?? ""),
      receivedAt: new Date(msg.internalDate ?? msg.envelope?.date ?? 0),
      part: located?.part ?? "text",
      encoding: located?.encoding ?? "",
    });
  }
  const mails: CodeMail[] = [];
  for (const h of heads) {
    let text = "";
    if (opts.subject.test(h.subject) && h.receivedAt.getTime() >= oldest) {
      const msg = await client.fetchOne(String(h.seq), { bodyParts: [h.part] });
      const body = (msg ? msg.bodyParts?.get(h.part) : undefined) ?? Buffer.alloc(0);
      text = mimeBodyToText(decodeTransfer(body, h.encoding), 20_000);
    }
    mails.push({ subject: h.subject, text, receivedAt: h.receivedAt });
  }
  return mails;
}

export type MailedCodeWait = CodeMailSpec & {
  /** Service name for the log. */
  label: string;
  requestedAt: Date;
  /** How long before the request a code may have been mailed and still be this one's; left out: never. */
  reusedForMs?: number;
  slackMs?: number;
  timeoutMs?: number;
  pollMs?: number;
  /** Aborted when the code is not needed any more: the wait ends and rejects. */
  signal?: AbortSignal;
};

/** What the wait runs on; tests hand in fakes. */
export type MailedCodeDeps = {
  inboxes: readonly SessionInbox[];
  now: () => number;
  /** Resolves after `ms`, or as soon as `wake` is aborted. */
  sleep: (ms: number, wake: AbortSignal) => Promise<void>;
};

const realDeps = (): MailedCodeDeps => ({
  inboxes: loadMailInboxes().map(inboxConnector),
  now: Date.now,
  sleep: (ms, signal) => delay(ms, undefined, { signal }).catch(() => undefined),
});

/** An error of several inboxes' as one: a lost connection is the cause when any is, since that one may pass. */
const causeOf = (errors: readonly unknown[]): unknown => errors.find(isImapConnectionError) ?? errors[0];
const messagesOf = (errors: readonly unknown[]): string => errors.map((e) => (e instanceof Error ? e.message : String(e))).join("; ");

/**
 * Open the mailbox of every inbox as {@link waitForMailedCode} will, and reject with a
 * {@link NoMailedCodeError} when none opens: asked before a service is made to mail a code. One that
 * opens is enough, and nothing is tried twice, since nothing was asked for yet.
 */
export async function assertSomeInboxOpens(label: string, { inboxes }: Pick<MailedCodeDeps, "inboxes"> = realDeps()): Promise<void> {
  const open = (inbox: SessionInbox): Promise<void> =>
    withMailSession(
      (session) => session.run(`${label} inbox check`, async (client) => (await client.getMailboxLock("INBOX", { readOnly: true })).release()),
      { inboxes: [inbox], delaysMs: [] }
    );
  try {
    await Promise.any(inboxes.map(open));
  } catch (err) {
    const errors = err instanceof AggregateError ? (err.errors as unknown[]) : [err];
    throw new NoMailedCodeError("inboxes_unreadable", messagesOf(errors), { cause: causeOf(errors) });
  }
}

/**
 * Poll the inboxes until the code for a request made at `requestedAt` arrives. Rejects with a
 * {@link NoMailedCodeError} after `timeoutMs` (default 180 s).
 */
export async function waitForMailedCode(opts: MailedCodeWait, { inboxes, now, sleep }: MailedCodeDeps = realDeps()): Promise<string> {
  const timeoutMs = opts.timeoutMs ?? 180_000;
  const pollMs = opts.pollMs ?? 5_000;
  const slackMs = opts.slackMs ?? CODE_MAIL_SLACK_MS;
  const waited = `${Math.round(timeoutMs / 1000)} s`;
  // Outside the session: a rerun after a dropped connection keeps the original wait.
  const started = now();
  log(`${opts.label}: waiting for the code mail (${inboxes.map((i) => i.address).join(", ")}, up to ${waited})`);
  const picks: { code: string; receivedAt: Date }[] = [];
  const found = new AbortController();
  const wake = opts.signal ? AbortSignal.any([found.signal, opts.signal]) : found.signal;

  /** Watch one inbox until it holds the code, another one does (after one more look), or the time is up. */
  const watch = (inbox: SessionInbox): Promise<void> =>
    withMailSession(
      (session) =>
        session.run(`${opts.label} code`, async (client) => {
          const lock = await client.getMailboxLock("INBOX", { readOnly: true });
          try {
            for (;;) {
              if (opts.signal?.aborted) throw new Error(`${opts.label}: the code is not needed any more`);
              const lastLook = found.signal.aborted;
              await client.noop().catch(() => undefined);
              let mails: CodeMail[] = [];
              // The code was already asked for, so one refused search is not the end of the watch: the next
              // look may work. Where the last one failed too, that is the failure, never «no code mail».
              let unread: MailboxUnreadableError | null = null;
              try {
                mails = await recentMails(client, opts, slackMs);
              } catch (err) {
                if (!(err instanceof MailboxUnreadableError)) throw err;
                unread = err;
              }
              const mayBeReused = opts.reusedForMs !== undefined && now() - started >= REUSED_CODE_ACCEPT_AFTER_MS;
              const picked =
                pickMailedCode(opts, mails, opts.requestedAt, slackMs) ?? (mayBeReused ? pickMailedCode(opts, mails, opts.requestedAt, opts.reusedForMs) : null);
              if (picked) {
                const reused = picked.receivedAt.getTime() < opts.requestedAt.getTime() - slackMs;
                log(`${opts.label}: code mail received at ${picked.receivedAt.toISOString()}${reused ? " (before this request — a still-valid code re-used)" : ""}`);
                picks.push(picked);
                found.abort();
                return;
              }
              if (lastLook) return;
              if (now() - started >= timeoutMs) {
                if (unread) throw unread;
                throw withoutCode(opts, mails.filter((m) => m.receivedAt.getTime() >= opts.requestedAt.getTime() - slackMs), waited);
              }
              await sleep(pollMs, wake);
            }
          } finally {
            lock.release();
          }
        }),
      { inboxes: [inbox], sleep: (ms) => sleep(ms, wake) }
    );

  // One inbox that cannot be read only loses: the others go on.
  const errors: unknown[] = [];
  const watches = Promise.all(inboxes.map((inbox) => watch(inbox).catch((err: unknown) => void errors.push(err))));
  const firstFound = new Promise<void>((resolve) => found.signal.addEventListener("abort", () => resolve(), { once: true }));
  await Promise.race([watches, firstFound]);
  if (picks.length > 0) {
    const allLooked = new AbortController();
    await Promise.race([watches.then(() => allLooked.abort()), sleep(LAST_LOOK_MS, allLooked.signal)]);
  }
  const newest = picks.sort((a, b) => b.receivedAt.getTime() - a.receivedAt.getTime())[0];
  if (newest) return newest.code;
  const noCode = errors.filter((e) => e instanceof NoMailedCodeError);
  const reason: NoMailedCodeReason =
    noCode.length === 0 ? "inboxes_unreadable" : noCode.some((e) => e.reason === "unreadable_code_mail") ? "unreadable_code_mail" : "no_code_mail";
  throw new NoMailedCodeError(reason, messagesOf(errors), { cause: causeOf(errors) });
}
