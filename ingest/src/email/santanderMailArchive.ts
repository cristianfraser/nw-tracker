/**
 * Santander's transactional mails: what the bank mails for each card payment, transfer, scheduled
 * transfer, bill payment and dollar purchase, plus the monthly «Paga tu estado de cuenta nacional»
 * notice that states the card's monto facturado. Nothing is decoded here: each mail is staged as
 * its sending time on the Chile clock (the bank day ends at 14:00 — the posting day is derived
 * from it), its subject and its text; `import:transfer-mails` reads them.
 *
 * Read-only on the mailbox (All Mail, so archived mail counts too).
 */
import type { ArchiveSpec } from "./mailFetcher.js";

/** The subjects that state a movement; marketing and notices are left out. */
const TRANSACTIONAL_SUBJECT =
  /^(Comprobante|Aviso de transferencia|Aviso de Transferencias?|Transferencia|Compra de divisas|Pago Deuda Nacional)/i;

/**
 * The card's monthly facturado notice, sent under several marketing subjects («Paga tu deuda
 * nacional en cuotas», «¡Paga tu Tarjeta de Crédito en cuotas!»…): a subject that may carry it is
 * downloaded, and kept only when its text states the facturado.
 */
const FACTURADO_SUBJECT = /paga (tu|la)\b.*(cuotas|deuda|estado de cuenta)/i;
const FACTURADO_TEXT = /monto total facturado/i;

/** The archive of Santander's transactional mails (a window read here, a mail stream for the transfer mails). */
export const SANTANDER_TRANSACTIONAL_ARCHIVE: ArchiveSpec = {
  from: "santander.cl",
  label: "Santander transactional mails",
  wantSubject: (subject) => TRANSACTIONAL_SUBJECT.test(subject) || FACTURADO_SUBJECT.test(subject),
  keep: (mail) => TRANSACTIONAL_SUBJECT.test(mail.subject) || FACTURADO_TEXT.test(mail.text),
  dir: "santander-mail-archive",
};
