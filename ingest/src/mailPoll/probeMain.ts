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
import { dueAtoms, readMailDueState, writeMailDueState } from "./dueState.js";
import { probeMail } from "./probe.js";
import { log } from "../log.js";

const dryRun = process.argv.includes("--dry-run");

async function main(): Promise<void> {
  const started = Date.now();
  const now = new Date();
  const { state, scanned } = await withMailSession((session) => probeMail(session, readMailDueState(), now));
  if (!dryRun) writeMailDueState(state);
  const answer: MailDueAnswer = { due: dueAtoms(state, now), ms: Date.now() - started };
  log(`mail probe: ${scanned} message(s) read, ${answer.due.length} command(s) due${dryRun ? " (dry run: state not written)" : ""}`);
  process.stdout.write(`${JSON.stringify(answer)}\n`);
}

main().catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
});
