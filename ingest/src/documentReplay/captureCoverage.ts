/**
 * What a replay's capture lacks: the sources with nothing kept, and the kinds the server never got.
 * A gap is a problem when its source is in use (`sourcesInUse`); a document kept and never taken is one whoever uses it.
 * Every name it states is one of this file's or the registry's own, never a file's.
 */
import { SOURCE_IDS, type IngestKindName, type SourceId } from "nw-tracker-contracts";
import { ATOMS, type Atom } from "../runner/atoms.js";
import { isFromMail, type CapturedDocument } from "./capture.js";
import { REPLAY_STEPS, type AcceptedGap } from "./replaySteps.js";
import type { ServerAnswer } from "./serverAnswers.js";

type AtomKey = keyof typeof ATOMS;

/** The last four are no accepted gaps, and only `left_out_by_selection` is never a problem. */
export type GapReason = AcceptedGap | "not_captured" | "captured_not_sent" | "refused" | "left_out_by_selection";
const KEPT_AND_LOST: ReadonlySet<GapReason> = new Set(["captured_not_sent", "refused"]);

type Feed = {
  /** Whose use makes a gap a problem. Two that feed one kind are two feeds where the payload or the documents tell them apart. */
  sources: readonly SourceId[];
  /** The kinds of document it is made from (`DOCUMENT_RULES`), and which of their files where a kind holds more than one makes. */
  documents: readonly string[];
  files?: RegExp;
  fetchedBy?: readonly AtomKey[];
  /** A person may have none of it: with nothing kept, no problem. */
  optional?: true;
};

/** Every kind the server takes: a new one does not compile until it says which documents it is made from, or why it may be missing. */
export const KIND_SOURCES: Record<IngestKindName, Feed | readonly Feed[] | AcceptedGap> = {
  "card.unbilled_movements": [
    { sources: ["santander"], documents: ["santander-card-feed"] },
    { sources: ["lider"], documents: ["lider-card-feed"] },
  ],
  "card.statement": [
    { sources: ["santander"], documents: ["card-statement", "santander-statement-json"], fetchedBy: ["santanderDocs", "santanderSession"] },
    { sources: ["lider"], documents: ["card-statement"], fetchedBy: ["liderStatements"] },
  ],
  "card.payment_receipt": { sources: ["santander"], documents: ["card-payment-receipt"], optional: true },
  "card.promotions": "no_figure_of_the_person",
  "bank.product_summary": "read_in_the_session_only",
  "bank_account.balances": { sources: ["santander"], documents: ["santander-card-feed"] },
  "bank_account.movements": { sources: ["santander"], documents: ["checking-listing-xlsx", "santander-usd-capture"] },
  "bank_account.statements": { sources: ["santander"], documents: ["checking-cartola", "cuenta-vista-cartola"] },
  "bank_account.foreign_statements": { sources: ["santander"], documents: ["foreign-checking-cartola"], optional: true },
  "bank_account.transfer_notices": { sources: ["mail"], documents: ["stream-mail"], files: /^mail-cache\/(bancochile-mail-archive__|santander-mail-archive__santander-transactional)/, optional: true },
  "bank_account.incoming_wires": { sources: ["mail"], documents: ["stream-mail"], files: /^mail-cache\/(security-mail-archive__|santander-mail-archive__santander-received)/, optional: true },
  "term_deposit.certificate": { sources: ["santander"], documents: ["deposit-certificate"], optional: true },
  "term_deposit.receipt": { sources: ["mail"], documents: ["stream-mail"], files: /^mail-cache\/santander-dap-mail__/, optional: true },

  "broker.notifications": { sources: ["fintual", "racional"], documents: ["broker-mail"] },
  "broker.movements": [
    { sources: ["fintual"], documents: ["fintual-reading"], files: /\/cash-interests-/ },
    { sources: ["racional"], documents: ["racional-read"], files: /\/movements-/ },
  ],
  "broker.positions": { sources: ["fintual"], documents: ["fintual-reading"], files: /\/positions-/ },
  "broker.balances": [
    { sources: ["fintual"], documents: ["fintual-reading"], files: /\/(wallet|peso)-balance-/ },
    { sources: ["racional"], documents: ["racional-read"], files: /\/holdings-/ },
  ],
  "broker.holdings": [
    { sources: ["fintual"], documents: ["fintual-reading"], files: /\/positions-/ },
    { sources: ["racional"], documents: ["racional-read"], files: /\/holdings-/ },
  ],
  "broker.catalog": [
    { sources: ["fintual"], documents: ["fintual-catalog"] },
    { sources: ["racional"], documents: ["racional-read"], files: /\/catalog-/, optional: true },
  ],
  "broker.goals": { sources: ["fintual"], documents: ["fintual-goals-reading"] },
  "broker.listed_trades": { sources: ["fintual"], documents: ["fintual-wallet-list"], optional: true },
  "broker.dividend_statement": { sources: ["fintual"], documents: ["fintual-document"], optional: true },
  "broker.dj1929_file": "sent_by_hand",
  "fund_account.transactions": { sources: ["fintual"], documents: ["fintual-transactions-certificate"], optional: true },
  "exchange.account_history": { sources: ["buda"], documents: ["exchange-history", "exchange-reading"] },

  "pension_account.balance": { sources: ["afp-uno"], documents: ["afp-uno-reading"], files: /^afp-uno-readings\// },
  "pension_account.certificates": { sources: ["afp-uno"], documents: ["afp-uno-reading"], files: /^afp-uno-certs\// },
  "unemployment_fund.balance": { sources: ["afc"], documents: ["afc-reading"] },
  "unemployment_fund.documents": { sources: ["afc"], documents: ["afc-document"] },
  "employment.payslips": { sources: ["buk"], documents: ["payslip"] },
  "payroll.parameters": { sources: ["buk"], documents: ["payroll-parameters"] },

  "mortgage.lender_statement": { sources: ["metlife"], documents: ["metlife-reading"] },
  "mortgage.payment_receipt": { sources: ["metlife"], documents: ["stream-mail"], files: /^mail-cache\/metlife-mail__/ },
  "mortgage.prepayment_simulation": { sources: ["mail"], documents: ["stream-mail"], files: /^mail-cache\/mortgage-simulation-mails__/, optional: true },
  "mortgage.loan_facts": "not_sent_by_ingest",

  "payment.processor_receipts": { sources: ["mail"], documents: ["stream-mail"], files: /^mail-cache\/payment-receipt-mails__/, optional: true },
  "purchase.shipments": { sources: ["mail"], documents: ["stream-mail"], files: /^mail-cache\/shipment-mails__/, optional: true },
  "shipment.tracking": "only_in_database",
  "utility.bill": { sources: ["mail"], documents: ["stream-mail"], files: /^mail-cache\/utility-bill-mails__/, optional: true },
  "merchant.purchase_document": { sources: ["mail"], documents: ["apple-mail"], optional: true },
  "store.receipt": { sources: ["mail"], documents: ["lider-receipt", "grocery-receipt"], optional: true },
  "store.receipt_backlog": { sources: ["mail"], documents: ["lider-receipt", "grocery-receipt"], optional: true },

  "security.issuers": "only_in_database",
  "calendar.holidays": "public_data",
  "calendar.sessions": "public_data",
};

/** The kinds of document (`DOCUMENT_RULES`) that no kind above is made from. */
export const DOCUMENTS_NOT_SENT: Readonly<Record<string, AcceptedGap>> = {
  "credit-line-cartola": "filed_only",
  "other-account-cartola": "filed_only",
  "non-statement-pdf": "filed_only",
  "unplaced-inbox-file": "filed_only",
  "fund-name-lookup": "read_beside_others",
};

/** Sources whose account a person types in: their documents alone build none (`accountsWithoutReader`). */
const ACCOUNT_BY_HAND: ReadonlySet<SourceId> = new Set(["metlife"]);

const feedsOf = (from: (typeof KIND_SOURCES)[IngestKindName]): readonly Feed[] => (typeof from === "string" ? [] : "sources" in from ? [from] : from);

const isMade = (d: CapturedDocument, f: Feed) =>
  f.documents.includes(d.kind) && (f.files === undefined || f.files.test(d.to)) && (f.fetchedBy === undefined || (d.fetchedBy !== null && f.fetchedBy.includes(d.fetchedBy)));

export type Coverage = {
  /** `<source>/<reader>` → why; the mail's readers are one, `mail`. */
  sources_with_nothing_captured: Record<string, GapReason>;
  /** `<kind>`, with its source where more than one feeds it. */
  kinds_not_sent: Record<string, GapReason>;
  /** Kinds of document captured that are never sent, by design. */
  documents_never_sent: Record<string, AcceptedGap>;
  problems: string[];
};

/**
 * The sources a person uses, each with what says so: its switch in the capture's `setup.json`, or in the
 * reference database, since a trial's can be off for what the installation reads. One switched off in both
 * is not in use, whatever accounts it left. Accounts count only where no switch says anything.
 */
export function sourcesInUse(o: {
  /** Null: the capture has no `setup.json`, and the product then runs every source, had or not. */
  captured: ReadonlyMap<SourceId, boolean> | null;
  reference: Readonly<Partial<Record<SourceId, boolean>>>;
  onFile: ReadonlySet<SourceId>;
}): Map<SourceId, string> {
  const out = new Map<SourceId, string>();
  for (const s of SOURCE_IDS) {
    if (o.captured === null && s === "mail") out.set(s, "mail is read where there is no setup.json");
    else if (o.captured?.get(s) === true) out.set(s, `${s} is switched on`);
    else if (o.captured !== null && o.reference[s] === true) out.set(s, `${s} is switched on in the reference`);
    else if (o.onFile.has(s) && (o.captured === null || o.reference[s] === undefined)) out.set(s, `${s} is on file in the reference`);
  }
  return out;
}

export function captureCoverage(c: {
  captured: readonly CapturedDocument[];
  replayed: readonly CapturedDocument[];
  inUse: ReadonlyMap<SourceId, string>;
  /** Those the reference holds something of and the replay's database nothing. */
  notBuilt: ReadonlySet<SourceId>;
  answers: readonly ServerAnswer[];
}): Coverage {
  const out: Coverage = { sources_with_nothing_captured: {}, kinds_not_sent: {}, documents_never_sent: {}, problems: [] };
  for (const [kind, why] of Object.entries(DOCUMENTS_NOT_SENT)) if (c.captured.some((d) => d.kind === kind)) out.documents_never_sent[kind] = why;
  const inUse = (sources: readonly SourceId[]) => sources.flatMap((s) => c.inUse.get(s) ?? []).join(", ");

  for (const key of Object.keys(REPLAY_STEPS) as AtomKey[]) {
    const step = REPLAY_STEPS[key];
    const atom: Atom = ATOMS[key];
    if (step.how === "run" || atom.resource === "gmail") continue;
    if (step.how === "none" && "accepted" in step) {
      out.sources_with_nothing_captured[atom.source ? `${atom.source}/${atom.id}` : atom.id] = step.accepted;
      continue;
    }
    if (!atom.source) throw new Error(`${atom.id}: a site's reader without a source`);
    if (c.captured.some((d) => d.fetchedBy === key || ("sameAs" in step && d.kind === step.sameAs))) continue;
    out.sources_with_nothing_captured[`${atom.source}/${atom.id}`] = "not_captured";
    const why = inUse([atom.source]);
    if (why) out.problems.push(`nothing captured of ${atom.source}/${atom.id}, and ${why}`);
  }
  // Which senders write to a person differs: only a mailbox with nothing at all is a gap.
  if (!c.captured.some(isFromMail)) {
    out.sources_with_nothing_captured.mail = "not_captured";
    if (inUse(["mail"])) out.problems.push(`nothing captured of mail, and ${inUse(["mail"])}`);
  }

  for (const [kind, from] of Object.entries(KIND_SOURCES)) {
    const answers = c.answers.filter((a) => a.kind === kind);
    if (typeof from === "string") {
      if (!answers.some((a) => a.taken)) out.kinds_not_sent[kind] = answers.length > 0 ? "refused" : from;
      continue;
    }
    const feeds = feedsOf(from);
    for (const feed of feeds) {
      const own = feeds.length === 1 ? answers : answers.filter((a) => a.source === null || feed.sources.includes(a.source));
      if (own.some((a) => a.taken)) continue;
      const reason = ((): GapReason => {
        if (own.length > 0) return "refused";
        if (c.replayed.some((d) => isMade(d, feed))) return "captured_not_sent";
        if (c.captured.some((d) => isMade(d, feed))) return "left_out_by_selection";
        return feed.optional ? "not_everyone_has_it" : "not_captured";
      })();
      const label = feeds.length === 1 ? kind : `${kind} (${feed.sources.join(", ")})`;
      out.kinds_not_sent[label] = reason;
      const why = inUse(feed.sources) || (KEPT_AND_LOST.has(reason) ? "its documents are in the capture" : "");
      if (why && (reason === "not_captured" || KEPT_AND_LOST.has(reason))) out.problems.push(`${label} never reached the server (${reason}), and ${why}`);
    }
  }
  // An answer does not always say whose document it was, and a taken one may have built nothing.
  const allFeeds = Object.values(KIND_SOURCES).flatMap(feedsOf);
  for (const source of c.notBuilt) {
    if (!c.inUse.has(source) || ACCOUNT_BY_HAND.has(source)) continue;
    const own = allFeeds.filter((f) => f.sources.length === 1 && f.sources[0] === source);
    if (c.replayed.some((d) => own.some((f) => isMade(d, f)))) out.problems.push(`the replay built nothing of ${source}, which the reference holds`);
  }
  return out;
}

/** Per kind of document its first and last month; a kind whose documents state no day has none. */
export function documentMonths(documents: readonly CapturedDocument[]): Record<string, string> {
  const months = new Map<string, string[]>();
  for (const d of documents) if (d.day !== null) months.set(d.kind, [...(months.get(d.kind) ?? []), d.day.slice(0, 7)]);
  return Object.fromEntries(
    [...months].map(([kind, all]) => {
      const sorted = all.sort();
      return [kind, `${sorted[0]} … ${sorted.at(-1)}`];
    })
  );
}
