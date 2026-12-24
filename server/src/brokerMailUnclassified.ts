/**
 * Broker mails the feeder's classifier fits to no template (`broker.notifications`' `unclassified`,
 * sent whole on every send). A new template from a broker would otherwise be filed silently as «not
 * a movement» — how the first Fintual sale in the «Vendiste N acciones de …» template went
 * unbooked (2026-12-21). They are counted by subject pattern (the subject with what varies between
 * two mails of one template taken out, `normalizeErrorMessage`) and answered to the feeder, which
 * lists them in the broker's one notice (`ingest-notice:broker-mail-review:<broker>`): a first
 * import of ten years of mail holds hundreds of them, and one condition each buried everything else.
 *
 * Until 2026-12-24 each mail was its own condition (`broker-mail:<broker>:<hash>`, its mail in
 * `broker_mail_unclassified`). {@link endPerMailBrokerConditions} ends the ones an installation
 * still has open; nothing raises that key any more.
 *
 * Runs inside the receiver's transaction: a dry run resolves nothing.
 */
import type { UnclassifiedBrokerMail, UnrecognisedBrokerTemplate } from "nw-tracker-contracts";
import { openAppMessageKeys, resolveAppMessages } from "./appMessages.js";
import { chileWallClockAt } from "./chileDate.js";
import { db } from "./db.js";
import { normalizeErrorMessage } from "./runtimeErrors.js";

type Broker = "fintual" | "racional";

const PER_MAIL_KEY_PREFIX = "broker-mail:";

/** The mails counted by subject pattern: the most mails first, then the pattern. */
export function unrecognisedBrokerTemplates(mails: readonly UnclassifiedBrokerMail[]): UnrecognisedBrokerTemplate[] {
  const byPattern = new Map<string, UnrecognisedBrokerTemplate>();
  for (const m of mails) {
    const pattern = normalizeErrorMessage(m.subject);
    const day = chileWallClockAt(new Date(m.occurred_at)).ymd;
    const group = byPattern.get(pattern);
    if (group == null) {
      byPattern.set(pattern, { pattern, count: 1, money_words: m.money_words, latest_on: day });
      continue;
    }
    group.count += 1;
    group.money_words ||= m.money_words;
    if (day > group.latest_on) group.latest_on = day;
  }
  return [...byPattern.values()].sort((a, b) => b.count - a.count || a.pattern.localeCompare(b.pattern));
}

/** Ends the per-mail conditions of a broker that are still open, and drops their stored mails. Returns the keys it resolved. */
export function endPerMailBrokerConditions(broker: Broker): string[] {
  const resolved: string[] = [];
  for (const key of openAppMessageKeys(`${PER_MAIL_KEY_PREFIX}${broker}:`)) {
    if (resolveAppMessages(key) > 0) resolved.push(key);
  }
  db.prepare(`DELETE FROM broker_mail_unclassified WHERE broker = ?`).run(broker);
  return resolved;
}
