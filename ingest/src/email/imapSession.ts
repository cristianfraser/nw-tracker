/**
 * IMAP sessions over the configured inboxes, opened again when a connection drops.
 *
 * Gmail resets a connection whose socket went quiet — on 2026-10-29 the Mac slept on battery,
 * waking ~45 s every five minutes, and every evening run lost one fetch to `read ECONNRESET`,
 * `Socket timeout` or `Connection not available`. imapflow also emits those as an `error` event,
 * which crashed the process when nobody listened. Here the event is listened to, and a session
 * that fails at the connection is run again from the start after a pause, twice at most.
 *
 * Running a session again must be safe, and every fetcher's is: each document is written and
 * recorded in the document ledger before the next one is read (a rerun skips it), and the
 * read-only fetchers rebuild their list from scratch at the start of `run`. An error that is not
 * the connection's (a wrong password, a template the fetcher refuses) is thrown at once.
 */
import { ImapFlow } from "imapflow";
import { ingestNoticeSubject } from "nw-tracker-contracts";
import { readKeychainSecret } from "../keychain.js";
import { log } from "../log.js";
import { reportKeyedNotices, reportStepResult } from "../stepResult.js";
import { loadMailInboxes, type MailInbox } from "./emailConfig.js";
import { HISTORY_READ_BUDGET_MS, HistoryBudget, keepJudgingSkippedMails, skippedMailLines, type HistoryMonths } from "./historyRead.js";
import { isImapConnectionError, MailboxUnreadableError } from "./imapErrors.js";

/** Pauses before the second and third attempt. Timers stall while the Mac sleeps, so a pause is awake time. */
export const IMAP_RETRY_DELAYS_MS = [15_000, 60_000];

/** Run `attempt` again after each delay while it fails at the connection. */
export async function retryOnConnectionError<T>(
  label: string,
  attempt: (n: number) => Promise<T>,
  opts?: { delaysMs?: number[]; sleep?: (ms: number) => Promise<void> }
): Promise<T> {
  const delays = opts?.delaysMs ?? IMAP_RETRY_DELAYS_MS;
  const sleep = opts?.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (let n = 1; ; n++) {
    try {
      return await attempt(n);
    } catch (err) {
      const delay = delays[n - 1];
      if (delay == null || !isImapConnectionError(err)) throw err;
      const code = (err as { code: string }).code;
      log(`e-mail: ${label} — connection lost (${code}), trying again in ${Math.round(delay / 1000)} s (attempt ${n + 1} of ${delays.length + 1})`);
      await sleep(delay);
    }
  }
}

/** What a session needs to open a connection; tests hand in a fake. */
export type ImapConnector = () => Promise<ImapFlow>;

/** An inbox a session reads. `connect` runs when the first unit needs it. */
export type SessionInbox = { address: string; connect: ImapConnector };

/** The inbox a unit runs on, as the readers name it; `first` = the first of the config. */
export type InboxRef = { address: string; first: boolean };

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);

/** Connect to a configured inbox (its Keychain password is read once per connector). */
export function inboxConnector(inbox: MailInbox): SessionInbox {
  return inboxConnectorWith(inbox, () => readKeychainSecret(inbox.keychain_service, inbox.address));
}

/** The same connection with the password from `secret`: the setup wizard checks one before storing it. */
export function inboxConnectorWith(inbox: MailInbox, secret: () => string): SessionInbox {
  // A mail bridge on this computer (Proton's) upgrades to TLS with a certificate it signed itself;
  // nothing leaves the machine. Any other host speaks TLS from the start, its certificate checked.
  const local = LOOPBACK_HOSTS.has(inbox.host);
  let password: string | null = null;
  return {
    address: inbox.address,
    async connect() {
      password ??= secret();
      const client = new ImapFlow({
        host: inbox.host,
        port: inbox.port,
        ...(local ? { secure: false, doSTARTTLS: true, tls: { rejectUnauthorized: false } } : { secure: true }),
        auth: { user: inbox.address, pass: password },
        logger: false,
      });
      // The pending command rejects with the same failure; the event only needs a listener.
      client.on("error", () => undefined);
      await client.connect();
      return client;
    },
  };
}

export type MailSessionOptions = {
  /** Default: every configured inbox. */
  inboxes?: SessionInbox[];
  /** One inbox by its connector alone. */
  connect?: ImapConnector;
  delaysMs?: number[];
  sleep?: (ms: number) => Promise<void>;
  /** The time first reads may take; default {@link HISTORY_READ_BUDGET_MS} from now. */
  historyBudget?: HistoryBudget;
};

type OpenInbox = SessionInbox & { ref: InboxRef; client: ImapFlow | null; openError: unknown; failure: unknown };

/**
 * A command's connections, one per inbox, shared by its units of work (one `archiveMails` call is
 * one unit). An inbox connects when its first unit runs (a command that reads only staged files never
 * connects) and stays open for the next. A unit that fails at the connection drops the client,
 * waits and runs again on a fresh one, twice at most per unit, so a drop during sender 20 never
 * redoes senders 1-19; any other error is thrown at once. `close` logs out.
 *
 * With several inboxes, one that cannot be opened, stays unreachable or whose mailbox cannot be read
 * (`MailboxUnreadableError`) does not stop the others: it
 * is left out for the rest of the session, and `withMailSession` fails the command once its work is
 * done, so the failure is reported and the other inboxes' mail is in.
 */
export class MailSession {
  /** Built on the first unit: a command that never connects needs no config or Keychain item. */
  private inboxes: OpenInbox[] | null = null;
  private readonly source: () => SessionInbox[];
  private readonly retry: { delaysMs?: number[]; sleep?: (ms: number) => Promise<void> };

  /** One for the command: its streams and inboxes share the step's time. */
  readonly historyBudget: HistoryBudget;
  private readonly histories = new Map<string, HistoryMonths & { first: boolean }>();
  private readonly oldMail = new Map<string, { label: string; lines: string[] }>();

  constructor(opts?: MailSessionOptions) {
    this.historyBudget = opts?.historyBudget ?? HistoryBudget.ofMs(HISTORY_READ_BUDGET_MS);
    const { connect, inboxes } = opts ?? {};
    this.source = () => inboxes ?? (connect ? [{ address: "inbox", connect }] : loadMailInboxes().map(inboxConnector));
    this.retry = { delaysMs: opts?.delaysMs, sleep: opts?.sleep };
  }

  private all(): OpenInbox[] {
    this.inboxes ??= this.source().map((i, n) => ({ ...i, ref: { address: i.address, first: n === 0 }, client: null, openError: null, failure: null }));
    return this.inboxes;
  }

  /** Every inbox of the session, in the config's order (no connection is opened). */
  addresses(): string[] {
    return this.all().map((i) => i.address);
  }

  /** Run `unit` on the first inbox. It must be safe to run again from the start. */
  async run<T>(label: string, unit: (client: ImapFlow) => Promise<T>): Promise<T> {
    const first = this.all()[0];
    if (!first) throw new Error("a mail session without an inbox");
    return this.runOn(first, label, unit);
  }

  /**
   * Run `unit` on every inbox, one after another, and return what each answered (see the class).
   * One mail can be in two inboxes: the caller counts it once, by its Message-ID.
   */
  async runAll<T>(label: string, unit: (client: ImapFlow, inbox: InboxRef) => Promise<T>): Promise<T[]> {
    const inboxes = this.all();
    if (inboxes.length === 1) return [await this.run(label, (client) => unit(client, inboxes[0]!.ref))];
    const out: T[] = [];
    for (const inbox of inboxes) {
      if (inbox.failure) continue;
      try {
        out.push(await this.runOn(inbox, `${label} (${inbox.address})`, (client) => unit(client, inbox.ref)));
      } catch (err) {
        if (!isImapConnectionError(err) && !(err instanceof MailboxUnreadableError) && err !== inbox.openError) throw err;
        inbox.failure = err;
        log(`e-mail: ${inbox.address} left out of this run: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (out.length === 0) throw inboxes[0]!.failure;
    return out;
  }

  /**
   * How much of its history a step has read in an inbox. `first`: this run was (part of) its first
   * read; one completed before counts as whole, so a command of many streams never seems to go back.
   */
  noteHistory(step: string, inbox: string, months: HistoryMonths, first: boolean): void {
    this.histories.set(`${step} ${inbox}`, { done: months.done, total: months.total, first });
  }

  /** The months of the command's first reads, all its streams and inboxes together; null when it made none. */
  firstRead(): HistoryMonths | null {
    const all = [...this.histories.values()];
    if (!all.some((h) => h.first)) return null;
    return { done: all.reduce((n, h) => n + h.done, 0), total: all.reduce((n, h) => n + h.total, 0) };
  }

  /** Old mails of `step` nothing could read, beside the ones its first read set aside: the step's notice, not its failure. */
  noteOldMail(step: string, label: string, lines: readonly string[]): void {
    const kept = this.oldMail.get(step)?.lines ?? [];
    this.oldMail.set(step, { label, lines: [...kept, ...lines] });
  }

  /** What `withMailSession` reports at the end: the first read's months, and each step's old mail that does not read. */
  report(env: NodeJS.ProcessEnv = process.env): void {
    const first_read = this.firstRead();
    if (first_read) reportStepResult({ first_read }, env);
    for (const [step, { label, lines }] of this.oldMail) {
      const setAside = skippedMailLines(step, this.addresses());
      // Never a mail set aside nor one pending: there is no notice to give or to end.
      if (setAside === null && lines.length === 0) continue;
      if (lines.length > 0) keepJudgingSkippedMails(step, this.addresses()[0]!);
      const all = [...(setAside ?? []), ...lines];
      const subject = ingestNoticeSubject(...step.split(/[^A-Za-z0-9]+/));
      const text = `${label}: ${all.length} old mail(s) could not be read and are tried again: ${all.slice(0, 3).join("; ")}${all.length > 3 ? "; …" : ""}`;
      reportKeyedNotices("mail-first-read-skipped", all.length > 0 ? [{ subject, text: text.slice(0, 480) }] : [], env, { subjectPrefixes: [subject] });
    }
  }

  /** The error naming the inboxes left out, or null when every one was read. */
  unreadInboxes(): Error | null {
    const failed = (this.inboxes ?? []).filter((i) => i.failure);
    if (failed.length === 0) return null;
    return new Error(`mail not read from ${failed.map((i) => `${i.address} (${i.failure instanceof Error ? i.failure.message : String(i.failure)})`).join(", ")}; the other inboxes were`);
  }

  private async runOn<T>(inbox: OpenInbox, label: string, unit: (client: ImapFlow) => Promise<T>): Promise<T> {
    // A connection the server closed while the command was busy elsewhere (a long server send) is
    // replaced at once, not discovered by a failed command and the retry's pause.
    if (inbox.client && inbox.client.usable === false) await this.drop(inbox);
    return retryOnConnectionError(
      label,
      async () => {
        if (!inbox.client) {
          try {
            inbox.client = await inbox.connect();
          } catch (err) {
            inbox.openError = err;
            throw err;
          }
        }
        try {
          return await unit(inbox.client);
        } catch (err) {
          if (isImapConnectionError(err)) await this.drop(inbox);
          throw err;
        }
      },
      this.retry
    );
  }

  /** Log out; safe to call twice. */
  async close(): Promise<void> {
    for (const inbox of this.inboxes ?? []) await this.drop(inbox);
  }

  private async drop(inbox: OpenInbox): Promise<void> {
    const client = inbox.client;
    inbox.client = null;
    if (client) await client.logout().catch(() => undefined);
  }
}

/** Open a session, run `fn` with it, and always close it; an inbox that could not be read fails it at the end. */
export async function withMailSession<T>(fn: (session: MailSession) => Promise<T>, opts?: MailSessionOptions): Promise<T> {
  const session = new MailSession(opts);
  try {
    const result = await fn(session);
    session.report();
    const unread = session.unreadInboxes();
    if (unread) throw unread;
    return result;
  } finally {
    await session.close();
  }
}
