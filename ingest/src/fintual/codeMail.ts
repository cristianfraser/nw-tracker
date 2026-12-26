/**
 * Fintual's one-time sign-in code: a mail from an address of Fintual's own domain, titled «Código para
 * entrar», whose text says «Este es tu código para entrar a tu cuenta» and then the six digits (a mail of
 * 2026-09). The code is read only right after that phrase. The title is matched loosely, so that a mail
 * written another way is a failure that says so and never reads as «no mail». (Racional's own code mail is the
 * one with the digits first, «<digits> es tu código».) The waiting is the generic `../email/codeMail.ts`.
 */
import fs from "node:fs";
import { assertSomeInboxOpens, NoMailedCodeError, waitForMailedCode, type MailedCodeDeps } from "../email/codeMail.js";
import { mailInboxesConfigPath } from "../email/emailConfig.js";
import { isImapConnectionError } from "../email/imapErrors.js";
import { sourceSwitchedOff } from "../setup/setupConfig.js";
import { FintualSignInError } from "./session.js";

/** As IMAP FROM matches it, a part of the header; whose mail it is is told by the address's domain. */
const CODE_MAIL_SENDER = "fintual";
const FINTUAL_DOMAINS = ["fintual.com", "fintual.cl"] as const;
const CODE_MAIL_SUBJECT = /c[oó]digo/i;
const CODE = /este es tu c[oó]digo para entrar a tu cuenta:?\s+(\d{6})(?!\d)/i;
/** A code from an earlier try is refused: only the two clocks' difference is allowed for. */
const SLACK_MS = 30_000;
/** Shorter than the sign-in's own wait for a code (`session.ts`), so that what the mail held is what the failure says. */
const WAIT_MS = 120_000;

/** The code in a Fintual code mail's text, or null when the text is not one. */
export function extractFintualCode(text: string): string | null {
  return CODE.exec(text.replace(/\s+/g, " "))?.[1] ?? null;
}

/** Throw where no code could be read, whatever Fintual mails (no mail set up, or no inbox opens): asked before the password is sent. */
export async function assertFintualCodeReadable(deps?: MailedCodeDeps): Promise<void> {
  const why = sourceSwitchedOff("mail") ?? (fs.existsSync(mailInboxesConfigPath()) ? null : "no mail inbox is set up");
  if (why !== null) {
    throw new FintualSignInError(
      "mail_not_set_up",
      `Not signing in to Fintual: it mails a one-time code at the sign-in, and the tracker cannot read it because ${why}. Set up the mail first (npm run setup, Mail inboxes). No password was sent.`
    );
  }
  try {
    await assertSomeInboxOpens("Fintual", deps);
  } catch (err) {
    if (!(err instanceof NoMailedCodeError)) throw err;
    throw new FintualSignInError(
      "inbox_not_open",
      `Not signing in to Fintual: it mails a one-time code at the sign-in, and no inbox opens to read it: ${err.message}. Check the mail step of npm run setup. No password was sent.`,
      { cause: err, passing: isImapConnectionError(err.cause) }
    );
  }
}

/** The code Fintual mailed for the sign-in sent at `requestedAt`. */
export async function waitForFintualCode(requestedAt: Date, signal: AbortSignal, deps?: MailedCodeDeps): Promise<string> {
  try {
    return await waitForMailedCode(
      {
        label: "Fintual",
        sender: CODE_MAIL_SENDER,
        senderDomains: FINTUAL_DOMAINS,
        subject: CODE_MAIL_SUBJECT,
        extractCode: extractFintualCode,
        requestedAt,
        slackMs: SLACK_MS,
        timeoutMs: WAIT_MS,
        signal,
      },
      deps
    );
  } catch (err) {
    if (!(err instanceof NoMailedCodeError)) throw err;
    if (err.reason === "inboxes_unreadable") {
      throw new FintualSignInError(
        "code_not_read",
        `Fintual asked for a one-time code, and no inbox could be read for it: ${err.message}. Check the mail step of npm run setup.`,
        { cause: err, passing: isImapConnectionError(err.cause) }
      );
    }
    const what =
      err.reason === "unreadable_code_mail"
        ? "The tracker's reading of that mail must be corrected (ingest/src/fintual/codeMail.ts)."
        : "The code must reach an inbox the tracker reads (npm run setup, Mail inboxes): one sent to a phone or an app cannot be read here.";
    throw new FintualSignInError("code_not_read", `Fintual asked for a one-time code, and it was not read. ${err.message}. ${what}`, { cause: err });
  }
}
