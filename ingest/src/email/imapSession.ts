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
import { readKeychainSecret } from "../keychain.js";
import { log } from "../log.js";
import { loadMailInboxes, type MailInbox } from "./emailConfig.js";

/** Pauses before the second and third attempt. Timers stall while the Mac sleeps, so a pause is awake time. */
export const IMAP_RETRY_DELAYS_MS = [15_000, 60_000];

const CONNECTION_ERROR_CODES = new Set([
  "ECONNRESET",
  "EPIPE",
  "ETIMEDOUT",
  "ETIMEOUT",
  "ECONNREFUSED",
  "ECONNABORTED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ENETUNREACH",
  "ENETDOWN",
  "EHOSTUNREACH",
  "NoConnection",
  "EConnectionClosed",
  "GREETING_TIMEOUT",
  "UPGRADE_TIMEOUT",
]);

/** True for a failure of the connection itself, never for an answer the server gave. */
export function isImapConnectionError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { code?: unknown; serverResponseCode?: unknown };
  // A refused login carries the server's own code (AUTHENTICATIONFAILED): trying again cannot help.
  if (e.serverResponseCode != null) return false;
  return typeof e.code === "string" && CONNECTION_ERROR_CODES.has(e.code);
}

/**
 * One inbox's mailbox could not be read (its folder list, its lock, a search the server refused): that
 * inbox's failure, not the command's, so `runAll` goes on with the others.
 */
export class MailboxUnreadableError extends Error {
  override name = "MailboxUnreadableError";
}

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

  constructor(opts?: MailSessionOptions) {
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
    const unread = session.unreadInboxes();
    if (unread) throw unread;
    return result;
  } finally {
    await session.close();
  }
}
