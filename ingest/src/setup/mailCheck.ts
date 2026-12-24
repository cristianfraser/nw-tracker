/**
 * The wizard's mailbox check: the connection every mail reader makes (`inboxConnector`, the
 * password from the Keychain item just stored), then the mailbox opened read-only and closed.
 */
import type { ImapFlow } from "imapflow";
import type { MailInbox } from "../email/emailConfig.js";
import { inboxConnector, isImapConnectionError } from "../email/imapSession.js";
import type { MailCheckResult } from "./wizard.js";

/** A login the server refused: imapflow marks it, and the server's own code says the same. */
function isAuthFailure(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { authenticationFailed?: unknown; serverResponseCode?: unknown };
  return e.authenticationFailed === true || e.serverResponseCode === "AUTHENTICATIONFAILED";
}

export async function checkMailInbox(inbox: MailInbox): Promise<MailCheckResult> {
  let client: ImapFlow | null = null;
  try {
    client = await inboxConnector(inbox).connect();
    await client.mailboxOpen("INBOX", { readOnly: true });
    return { ok: true };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, kind: isAuthFailure(err) ? "auth" : isImapConnectionError(err) ? "connection" : "other", message };
  } finally {
    await client?.logout().catch(() => undefined);
  }
}
