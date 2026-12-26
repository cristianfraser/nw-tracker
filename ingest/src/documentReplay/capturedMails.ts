/**
 * A document replay's mail read: the mails another installation cached for a stream, staged as its
 * first read staged them.
 */
import fs from "node:fs";
import { addDaysIso, chileDayOf } from "nw-tracker-contracts/formats/dates";
import type { MailSession } from "../email/imapSession.js";
import { MailCache } from "../email/mailCache.js";
import { listPendingMails, mergePending, stagePending, type MailStreamRead, type MailStreamSpec } from "../email/mailCursor.js";
import type { ArchivedMail } from "../email/mailFetcher.js";
import { log } from "../log.js";
import { pendingPastLimit } from "../pendingLimit.js";

/**
 * An entry staged leaves the cache (the replay's own copy), so the next read finds only what was
 * put there since, as a cursor does.
 */
export async function readCapturedMailStream(
  session: MailSession,
  spec: MailStreamSpec,
  opts: { dryRun: boolean; now?: Date; todayYmd?: string }
): Promise<MailStreamRead> {
  const now = opts.now ?? new Date();
  const today = opts.todayYmd ?? chileDayOf(now);
  const stored = new MailCache(spec.dir, spec.label).stored<ArchivedMail>();
  const fresh = stored.map((s) => s.mail).filter((mail) => spec.wantSubject(mail.subject) && (!spec.keep || spec.keep(mail)));
  if (!opts.dryRun) {
    stagePending(spec.stream, fresh, now, addDaysIso(today, -spec.bootstrapDays));
    for (const s of stored) fs.rmSync(s.file);
  }
  const onDisk = listPendingMails(spec.stream);
  const pending = opts.dryRun ? mergePending(onDisk, fresh, now) : onDisk;
  log(`e-mail: ${spec.label} — document replay: ${fresh.length} cached mail(s), ${pending.length} pending`);
  return {
    stream: spec.stream,
    pending,
    fresh: fresh.length,
    bootstrapped: fresh.length > 0,
    stale: pending.filter((p) => pendingPastLimit(p.staged_at, now)),
    noteOld: (lines) => session.noteOldMail(spec.stream, spec.label, lines),
  };
}
