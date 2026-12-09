/**
 * Shipment mails nothing reads (docs/deliveries-plan.md §2.2, «detection»): which senders write
 * about goods on their way that no shipment source (`SHIPMENT_MAIL_SOURCES`) reads, so a person can
 * tell which store is worth a decoder.
 *
 * A mail stream of its own (`shipment-mails/unread`, `email/mailCursor.ts`) searches All Mail for
 * shipping words in the subject, outside Promotions and leaving out every source's sender; each
 * new mail is reported once as a notice of the «Shipment check» step, one per sender, and never
 * kept pending (it is no document of the app). Nothing is sent to the server and nothing is
 * stored but the stream's cursor: a sender keeps being reported while it keeps writing, until a
 * source reads it.
 */
import type { ArchivedMail } from "../email/mailFetcher.js";

/** Subject words of a mail about a shipment (Spanish and English), as Gmail's `subject:` terms. */
const SUBJECT_TERMS = [
  "shipped",
  "shipment",
  '"on the way"',
  '"on its way"',
  "dispatched",
  '"out for delivery"',
  "delivered",
  "arriving",
  '"en camino"',
  "despachado",
  "despachamos",
  "entregamos",
  "entregado",
  '"en reparto"',
  '"tu envío"',
  '"llega hoy"',
  '"llegó tu"',
  '"ya llegó"',
  '"has recogido"',
] as const;

/** The stream's Gmail search: shipping subjects, Promotions and every source's sender left out. */
export function unreadShipmentMailQuery(sourceSenders: readonly string[]): string {
  if (sourceSenders.length === 0) throw new Error("unread shipment mails: no source senders to leave out");
  return `-category:promotions -from:(${sourceSenders.join(" OR ")}) subject:(${SUBJECT_TERMS.join(" OR ")})`;
}

/** Whether a mail's sender is one a source reads (`from` may be an address or a domain). */
function readBySource(from: string, sourceSenders: readonly string[]): boolean {
  const address = from.toLowerCase();
  return sourceSenders.some((s) => {
    const sender = s.toLowerCase();
    return sender.includes("@") ? address === sender : address === sender || address.endsWith(`@${sender}`) || address.endsWith(`.${sender}`);
  });
}

/**
 * One notice per sender of `mails` no source reads: how many, and the newest one's day and
 * subject. Senders in order of their newest mail, newest first.
 */
export function unreadShipmentMailNotices(mails: readonly ArchivedMail[], sourceSenders: readonly string[]): string[] {
  const bySender = new Map<string, ArchivedMail[]>();
  for (const m of mails) {
    if (readBySource(m.from, sourceSenders)) continue;
    const key = m.from.toLowerCase();
    bySender.set(key, [...(bySender.get(key) ?? []), m]);
  }
  return [...bySender.entries()]
    .map(([from, list]) => {
      const newest = [...list].sort((a, b) => b.sent_at_chile.localeCompare(a.sent_at_chile))[0]!;
      return { from, list, newest };
    })
    .sort((a, b) => b.newest.sent_at_chile.localeCompare(a.newest.sent_at_chile))
    .map(({ from, list, newest }) => {
      const name = newest.from_name ? ` (${newest.from_name})` : "";
      const subject = newest.subject.replace(/\s+/g, " ").trim();
      return `shipment mail no source reads: ${from}${name}, ${list.length} new — latest ${newest.sent_at_chile.slice(0, 10)} «${subject}»`;
    });
}
