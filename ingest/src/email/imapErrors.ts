/** How a failure of the mail connection is told from one inbox's and from any other (`imapSession.ts`, `historyRead.ts`). */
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
