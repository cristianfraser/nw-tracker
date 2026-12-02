/**
 * The mail streams' pending mails (`mailCursor.ts`), by hand: what is waiting, and the sanctioned
 * way out for a mail that will never get a final answer from the server.
 *
 *   npm run mail:pending -w nw-tracker-ingest                                   # every stream's pending mails
 *   npm run mail:pending -w nw-tracker-ingest -- --stream=utility-bills/enel    # one stream's
 *   npm run mail:pending -w nw-tracker-ingest -- --release --stream=<stream> --id=<message id> --reason=<why>
 *
 * A release removes the mail from pending and appends it, with the reason and the time, to
 * `cfraser/mail-pending-released.jsonl`. It needs the stream, the id and a reason; anything else
 * (no such mail, an empty reason) exits non-zero and changes nothing.
 */
import { log } from "../log.js";
import { listPendingMails, listPendingStreams, MAIL_PENDING_STALE_DAYS, releasedByHandLogFile, releasePendingMailByHand } from "./mailCursor.js";

const argv = process.argv.slice(2);
const arg = (name: string) => argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);

function main(): number {
  const stream = arg("stream");
  if (argv.includes("--release")) {
    const id = arg("id");
    const reason = arg("reason");
    if (!stream || !id || !reason) {
      console.error("Usage: mail:pending -- --release --stream=<stream> --id=<message id> --reason=<why>");
      return 2;
    }
    const p = releasePendingMailByHand(stream, id, reason);
    log(`released ${p.id} («${p.mail.subject}» of ${p.mail.sent_at_chile}, pending since ${p.staged_at.slice(0, 10)}) from ${stream}: ${reason}`);
    log(`logged in ${releasedByHandLogFile()}`);
    return 0;
  }
  const staleBefore = Date.now() - MAIL_PENDING_STALE_DAYS * 86_400_000;
  const streams = stream ? [stream] : listPendingStreams();
  let total = 0;
  for (const s of streams) {
    const pending = listPendingMails(s);
    if (pending.length === 0) continue;
    log(`${s}: ${pending.length} pending`);
    for (const p of pending) {
      const stale = Date.parse(p.staged_at) < staleBefore ? " STALE" : "";
      log(`  ${p.mail.sent_at_chile} «${p.mail.subject}» id=${p.id} since ${p.staged_at.slice(0, 10)}${stale}`);
    }
    total += pending.length;
  }
  log(`${total} pending mail(s)`);
  return 0;
}

try {
  process.exitCode = main();
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
}
