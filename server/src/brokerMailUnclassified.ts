/**
 * Broker mails the feeder's classifier fits to no template (`broker.notifications`' `unclassified`,
 * sent whole on every send). A new template from a broker would otherwise be filed silently as «not
 * a movement» — how the first Fintual sale in the «Vendiste N acciones de …» template went
 * unbooked (2026-12-21). Each mail is a condition, «Broker mail not classified» (key
 * `broker-mail:<broker>:<16 hex of the Message-ID's sha256>`), notified once
 * (`broker_mail_unclassified`): a person who reads it and finds no movement resolves it by hand, and
 * it stays resolved. A mail a later send no longer lists (a template now reads it, as a movement or
 * as a known non-movement) resolves its condition and leaves the table.
 *
 * Runs inside the receiver's transaction: a dry run raises and resolves nothing.
 */
import crypto from "node:crypto";
import type { UnclassifiedBrokerMail, UnclassifiedBrokerMailReport } from "nw-tracker-contracts";
import { insertAppMessage, openAppMessageKeys, resolveAppMessages } from "./appMessages.js";
import { db } from "./db.js";

type Broker = "fintual" | "racional";

const KEY_PREFIX = "broker-mail:";
export const BROKER_MAIL_UNCLASSIFIED_TITLE = "Broker mail not classified";

/** The condition key of one broker mail. */
export function brokerMailConditionKey(broker: Broker, messageId: string): string {
  return `${KEY_PREFIX}${broker}:${crypto.createHash("sha256").update(messageId).digest("hex").slice(0, 16)}`;
}

function notificationBody(broker: Broker, m: UnclassifiedBrokerMail): string {
  return [
    `${broker} · ${m.occurred_at.slice(0, 10)} · «${m.subject}»`,
    m.money_words
      ? "The subject names money or a trade, and no template reads it: a movement may be missing. The broker import fails until this is resolved."
      : "No template reads this mail, so the app cannot tell whether it is a movement.",
    "If it moves money, the broker mail classifier needs a template for it (ingest/src/brokers/brokerEmail.ts). If it does not, resolve this.",
  ].join("\n");
}

export function settleUnclassifiedBrokerMail(broker: Broker, mails: readonly UnclassifiedBrokerMail[]): UnclassifiedBrokerMailReport {
  const stored = new Set(
    (db.prepare(`SELECT condition_key FROM broker_mail_unclassified WHERE broker = ?`).all(broker) as { condition_key: string }[]).map(
      (r) => r.condition_key
    )
  );
  const listed = new Map(mails.map((m) => [brokerMailConditionKey(broker, m.message_id), m]));
  const notified: string[] = [];
  for (const [key, m] of listed) {
    if (stored.has(key)) {
      db.prepare(`UPDATE broker_mail_unclassified SET snippet = ? WHERE condition_key = ? AND snippet IS NOT ?`).run(m.snippet, key, m.snippet);
      continue;
    }
    insertAppMessage("notification", BROKER_MAIL_UNCLASSIFIED_TITLE, notificationBody(broker, m), { conditionKey: key });
    db.prepare(
      `INSERT INTO broker_mail_unclassified (condition_key, broker, message_id, subject, snippet, occurred_at) VALUES (?, ?, ?, ?, ?, ?)`
    ).run(key, broker, m.message_id, m.subject, m.snippet, m.occurred_at);
    notified.push(key);
  }
  const resolved: string[] = [];
  const brokerPrefix = `${KEY_PREFIX}${broker}:`;
  for (const key of new Set([...stored, ...openAppMessageKeys(brokerPrefix)])) {
    if (listed.has(key)) continue;
    db.prepare(`DELETE FROM broker_mail_unclassified WHERE condition_key = ?`).run(key);
    if (resolveAppMessages(key) > 0) resolved.push(key);
  }
  const open = new Set(openAppMessageKeys(brokerPrefix));
  return {
    open: [...listed]
      .filter(([key]) => open.has(key))
      .map(([key, m]) => ({ message_id: m.message_id, subject: m.subject, condition_key: key, money_words: m.money_words })),
    notified,
    resolved,
  };
}
