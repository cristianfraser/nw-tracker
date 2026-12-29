import { MAIL_DOCUMENT_SOURCES } from "../email/mailSources.js";
import { BROKER_EMAIL_SENDERS } from "../email/fetch.js";
import { archiveQuery, type MailQuery } from "../email/mailFetcher.js";
import { METLIFE_RECEIPT_STREAM, METLIFE_RECEIPT_ARCHIVE } from "../metlife/paymentReceiptMail.js";
import { PREPAYMENT_SIMULATION_SOURCES, prepaymentSimulationStreamSpec } from "../mortgage/prepaymentSimulationMails.js";
import { PAYMENT_PROCESSORS, paymentReceiptStreamSpec } from "../payments/paymentReceiptMails.js";
import { SHIPMENT_MAIL_SOURCES, shipmentStreamSpec } from "../shipments/shipmentMails.js";
import { SANTANDER_TERM_DEPOSIT_ARCHIVE, SANTANDER_TERM_DEPOSIT_STREAM } from "../termDeposits/santanderReceiptMail.js";
import { TRANSFER_MAIL_SOURCES, transferMailStreamSpec } from "../transfers/transferMailSources.js";
import { utilityProviders, utilityStreamSpec } from "../utilities/utilityProviders.js";
import { INCOMING_WIRE_SOURCES, incomingWireStreamSpec } from "../wires/incomingWiresStep.js";

/** One search a mail command makes: what it asks Gmail for, and the stream whose pending folder (`cfraser/mail-pending/<slug>`) holds its unanswered mails (null for a command with no pending list: the document fetchers, broker mail). */
export type MailRoute = { stream: string | null; query: MailQuery };

export type MailPollAtomId =
  | "santander-docs"
  | "lider-statements"
  | "lider-boletas"
  | "fintual-docs"
  | "fintual-certificado"
  | "apple-mail-fetch"
  | "broker-fetch"
  | "transfer-mails"
  | "payment-receipt-mails"
  | "utility-bills"
  | "metlife-receipts"
  | "mortgage-simulations"
  | "term-deposit-mails"
  | "shipment-mails";

/** The window argument of a stream spec is irrelevant to the search; the specs are built with one day. */
const ANY_WINDOW = 1;

const streamRoute = (spec: { stream: string; from?: string; gmraw?: string }): MailRoute => ({ stream: spec.stream, query: archiveQuery(spec) });

/** The `fetchMailMain.ts <source>` commands: the source's own query, no pending list. */
const documentRoute = (source: string): (() => MailRoute[]) => () => {
  const s = MAIL_DOCUMENT_SOURCES[source];
  if (!s) throw new Error(`no mail document source «${source}»`);
  return [{ stream: null, query: s.query }];
};

/**
 * The mail commands the mail poll gates, by atom id (`ingest/src/runner/atoms.ts`), each with every
 * search it makes. Built from the same source lists and spec functions the commands' Main files
 * read, so a route can never drift from what its command searches. Computed with no network and no
 * Keychain (a command's config file is read at call time, as the command reads it).
 */
export const MAIL_POLL_ROUTES: Readonly<Record<MailPollAtomId, () => MailRoute[]>> = {
  "santander-docs": documentRoute("santander-docs"),
  "lider-statements": documentRoute("lider-statements"),
  "lider-boletas": documentRoute("lider-boletas"),
  "fintual-docs": documentRoute("fintual-docs"),
  "fintual-certificado": documentRoute("fintual-certificado"),
  "apple-mail-fetch": documentRoute("apple-mail"),
  // `fetch:emails` searches all its senders in one OR; each sender is a route (the poll wakes on any).
  "broker-fetch": () => BROKER_EMAIL_SENDERS.map((from) => ({ stream: null, query: { from } })),
  "transfer-mails": () => [
    ...TRANSFER_MAIL_SOURCES.map((s) => streamRoute(transferMailStreamSpec(s, ANY_WINDOW))),
    ...INCOMING_WIRE_SOURCES.map((s) => streamRoute(incomingWireStreamSpec(s, ANY_WINDOW))),
  ],
  "payment-receipt-mails": () => PAYMENT_PROCESSORS.map((p) => streamRoute(paymentReceiptStreamSpec(p, ANY_WINDOW))),
  "utility-bills": () => utilityProviders().map((p) => streamRoute(utilityStreamSpec(p, ANY_WINDOW))),
  "metlife-receipts": () => [streamRoute({ ...METLIFE_RECEIPT_ARCHIVE, stream: METLIFE_RECEIPT_STREAM })],
  "mortgage-simulations": () => PREPAYMENT_SIMULATION_SOURCES.map((s) => streamRoute(prepaymentSimulationStreamSpec(s, ANY_WINDOW))),
  "term-deposit-mails": () => [streamRoute({ ...SANTANDER_TERM_DEPOSIT_ARCHIVE, stream: SANTANDER_TERM_DEPOSIT_STREAM })],
  // Not the `shipment-mails/unread` reporter: its gmraw matches any shipping word from unknown senders.
  "shipment-mails": () => SHIPMENT_MAIL_SOURCES.map((s) => streamRoute(shipmentStreamSpec(s, ANY_WINDOW))),
};
