/**
 * The mail probe as a child process of the ingest service (`POST /mail/due`): an IMAP socket error
 * must never reach the service, which exits on an uncaught exception.
 *
 *   npm run probe:mail -w nw-tracker-ingest [-- --dry-run]
 *
 * Prints ONE JSON line on stdout, a `MailDueAnswer`; everything else goes to stderr. `--dry-run`
 * computes and prints without writing the state. Exit 1 with the message on stderr on any error.
 */
import type { MailDueAnswer } from "nw-tracker-contracts";
import { withMailSession } from "../email/imapSession.js";
import { installDueAtoms, readMailDueState, writeMailDueState } from "./dueState.js";
import { probeMail, PROBE_SESSION_OPTIONS } from "./probe.js";
import { MAIL_POLL_ROUTES } from "./routes.js";
import { log } from "../log.js";
import { sourceSwitchedOff } from "../setup/setupConfig.js";

const dryRun = process.argv.includes("--dry-run");

async function main(): Promise<void> {
  const started = Date.now();
  // Mail switched off in the setup: no inbox is opened and nothing is due.
  if (sourceSwitchedOff("mail") !== null) {
    process.stdout.write(`${JSON.stringify({ due: [], ms: 0 } satisfies MailDueAnswer)}\n`);
    return;
  }
  const now = new Date();
  const { state, scanned } = await withMailSession(
    // Written inside, inbox by inbox: with one unread the session fails below, and what the others matched stays.
    (session) => probeMail(session, readMailDueState(), now, MAIL_POLL_ROUTES, dryRun ? undefined : writeMailDueState),
    PROBE_SESSION_OPTIONS
  );
  const answer: MailDueAnswer = { due: installDueAtoms(state, now), ms: Date.now() - started };
  log(`mail probe: ${scanned} message(s) read, ${answer.due.length} command(s) due${dryRun ? " (dry run: state not written)" : ""}`);
  process.stdout.write(`${JSON.stringify(answer)}\n`);
}

main().catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
});
