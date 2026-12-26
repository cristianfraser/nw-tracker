/**
 * The wizard's mailbox check: the connection every mail reader makes (`inboxConnector`'s), with
 * the password just typed, which is not stored yet, or the stored one, then the mailbox opened read-only and closed.
 */
import type { ImapFlow } from "imapflow";
import type { MailInbox } from "../email/emailConfig.js";
import { isImapConnectionError } from "../email/imapErrors.js";
import { inboxConnector, inboxConnectorWith } from "../email/imapSession.js";
import type { MailCheckResult } from "./wizard.js";

/** A login the server refused: imapflow marks it, and the server's own code says the same. */
function isAuthFailure(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { authenticationFailed?: unknown; serverResponseCode?: unknown };
  return e.authenticationFailed === true || e.serverResponseCode === "AUTHENTICATIONFAILED";
}

export async function checkMailInbox(inbox: MailInbox, password: string | null): Promise<MailCheckResult> {
  let client: ImapFlow | null = null;
  try {
    client = await (password === null ? inboxConnector(inbox) : inboxConnectorWith(inbox, () => password)).connect();
    await client.mailboxOpen("INBOX", { readOnly: true });
    return { ok: true };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, kind: isAuthFailure(err) ? "auth" : isImapConnectionError(err) ? "connection" : "other", message };
  } finally {
    await client?.logout().catch(() => undefined);
  }
}
