/**
 * Fintual's one-time sign-in code: six digits in a mail whose title and text both open with
 * «<digits> es tu código …» (a mail of 2026-08), so the code is read only where that phrase follows
 * it. Any address of Fintual's counts, since one that was not looked at would read as «no mail»; its
 * other notices are told by their title. Anything else titled as a code mail is a failure that says so,
 * never a guess. The waiting is the generic `../email/codeMail.ts`.
 */
import fs from "node:fs";
import { NoMailedCodeError, waitForMailedCode, type MailedCodeDeps } from "../email/codeMail.js";
import { mailInboxesConfigPath } from "../email/emailConfig.js";
import { isImapConnectionError } from "../email/imapErrors.js";
import { sourceSwitchedOff } from "../setup/setupConfig.js";
import { FintualSignInError } from "./session.js";

/** As IMAP FROM matches it: a part of the sender. */
const CODE_MAIL_SENDER = "fintual";
const CODE_MAIL_SUBJECT = /c[oó]digo/i;
const CODE = /(?<!\d)(\d{6})\s+es tu c[oó]digo/i;
/** A code from an earlier try is refused: only the two clocks' difference is allowed for. */
const SLACK_MS = 30_000;
/** Shorter than the sign-in's own wait for a code (`session.ts`), so that what the mail held is what the failure says. */
const WAIT_MS = 120_000;

/** The code of a Fintual code mail, or null when it is not one. */
export function extractFintualCode(text: string, subject: string): string | null {
  return (CODE.exec(subject) ?? CODE.exec(text.replace(/\s+/g, " ")))?.[1] ?? null;
}

/** Throw where no code could be read on this installation, whatever Fintual mails: asked before the password is sent. */
export function assertFintualCodeReadable(): void {
  const why = sourceSwitchedOff("mail") ?? (fs.existsSync(mailInboxesConfigPath()) ? null : "no mail inbox is set up");
  if (why === null) return;
  throw new FintualSignInError(
    "mail_not_set_up",
    `Not signing in to Fintual: it mails a one-time code at the sign-in, and the tracker cannot read it because ${why}. Set up the mail first (npm run setup, Mail inboxes). No password was sent.`
  );
}

/** The code Fintual mailed for the sign-in sent at `requestedAt`. */
export async function waitForFintualCode(requestedAt: Date, signal: AbortSignal, deps?: MailedCodeDeps): Promise<string> {
  try {
    return await waitForMailedCode(
      {
        label: "Fintual",
        sender: CODE_MAIL_SENDER,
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
