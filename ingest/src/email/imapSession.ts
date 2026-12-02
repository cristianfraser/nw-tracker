/**
 * One Gmail IMAP session, opened again when the connection drops.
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
import { loadBrokerEmailConfig } from "./emailConfig.js";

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

/** Connect to the configured Gmail account (the Keychain password is read once per connector). */
export function gmailConnector(): ImapConnector {
  const config = loadBrokerEmailConfig();
  const password = readKeychainSecret(config.keychain_service, config.address);
  return async () => {
    const client = new ImapFlow({
      host: config.host,
      port: config.port,
      secure: true,
      auth: { user: config.address, pass: password },
      logger: false,
    });
    // The pending command rejects with the same failure; the event only needs a listener.
    client.on("error", () => undefined);
    await client.connect();
    return client;
  };
}

export type MailSessionOptions = { connect?: ImapConnector; delaysMs?: number[]; sleep?: (ms: number) => Promise<void> };

/**
 * One Gmail connection shared by the units of work of a command (one `archiveMails` call is one
 * unit). It connects when the first unit runs (a command that reads only staged files never
 * connects) and stays open for the next. A unit that fails at the connection drops the client,
 * waits and runs again on a fresh one, twice at most per unit, so a drop during sender 20 never
 * redoes senders 1-19; any other error is thrown at once. `close` logs out.
 */
export class MailSession {
  private client: ImapFlow | null = null;
  /** Built on the first unit: a command that never connects needs no config or Keychain item. */
  private connector: ImapConnector | null;
  private readonly retry: { delaysMs?: number[]; sleep?: (ms: number) => Promise<void> };

  constructor(opts?: MailSessionOptions) {
    this.connector = opts?.connect ?? null;
    this.retry = { delaysMs: opts?.delaysMs, sleep: opts?.sleep };
  }

  /** Run `unit` on the open connection. It must be safe to run again from the start. */
  async run<T>(label: string, unit: (client: ImapFlow) => Promise<T>): Promise<T> {
    // A connection Gmail closed while the command was busy elsewhere (a long server send) is
    // replaced at once, not discovered by a failed command and the retry's pause.
    if (this.client && this.client.usable === false) await this.drop();
    return retryOnConnectionError(
      label,
      async () => {
        try {
          if (!this.client) {
            this.connector ??= gmailConnector();
            this.client = await this.connector();
          }
          return await unit(this.client);
        } catch (err) {
          if (isImapConnectionError(err)) await this.drop();
          throw err;
        }
      },
      this.retry
    );
  }

  /** Log out; safe to call twice. */
  async close(): Promise<void> {
    await this.drop();
  }

  private async drop(): Promise<void> {
    const client = this.client;
    this.client = null;
    if (client) await client.logout().catch(() => undefined);
  }
}

/** Open a session, run `fn` with it, and always close it. */
export async function withMailSession<T>(fn: (session: MailSession) => Promise<T>, opts?: MailSessionOptions): Promise<T> {
  const session = new MailSession(opts);
  try {
    return await fn(session);
  } finally {
    await session.close();
  }
}

/** One unit on a session of its own: for a flow that must not share (see `codeMail.ts`) or a command with one read. */
export async function withImapSession<T>(label: string, run: (client: ImapFlow) => Promise<T>): Promise<T> {
  return withMailSession((session) => session.run(label, run));
}
