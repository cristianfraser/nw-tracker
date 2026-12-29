import { z } from "zod";
import { INGEST_RUN_STEP_LINE_MAX, INGEST_RUN_STEP_NOTICES_MAX } from "./runLimits.js";

/**
 * Keyed notices (docs/everything-attention-plan.md §2.5, decision §8.7): a step notice that
 * describes a state recurring every run until it is fixed (a short card listing, a statement not
 * read, an account not reached, a backup grown past its threshold…) carries a condition key,
 * `ingest-notice:<family>:<subject>`, instead of being a new keyless notice each run.
 *
 * The family is a closed list: each names one judgment one ingest command makes. A step that made
 * the judgment this run says so (`families`, even when it found nothing to report), and lists the
 * keys that stand; the server raises each key once while it is not open and resolves every open
 * key of a judged family that a passing step no longer lists. A step that did not make the
 * judgment (a gate left it out, the copy was a change set, not a full one) names no family, so its
 * silence resolves nothing.
 *
 * The subject says which thing the notice is about (a card's last4 with its currency, a currency,
 * a broker, a flow id): lowercase letters, digits, `-` and `_`, at most 40 characters, never an
 * amount or free text.
 */
export const INGEST_NOTICE_FAMILIES = [
  // A card listing shorter than the bank's cupo says (Santander / Lider BCI card movements import).
  "santander-card-listing",
  "lider-card-listing",
  // A card's other-currency statement not read (the Santander session's statements step).
  "santander-card-statement",
  // The dollar checking account not reached (the Santander session's checking USD capture).
  "santander-checking-usd",
  // Racional rows staged with their detail unopened (the Racional crawl).
  "racional-detail",
  // Racional movements whose account is not on file and could not be created (the Racional movements import).
  "racional-held",
  // Racional movements listed but not read whole, whose days are not booked (the Racional movements import).
  "racional-unread",
  // A managed portfolio's fund whose purchase mail states no shares, so its pesos are not booked (the Racional mail import).
  "racional-portfolio-shares",
  // Card-payment receipts whose bank document, or whose card or account, has not come (the Santander receipts import), by payment month.
  "payment-receipt-waiting",
  // A Santander statement held for a card no account is of (the Santander statements import), by contract and month.
  "santander-statement-waiting",
  // A bank session's listing of a card or account no document on file names yet (the Santander listing imports), by feed.
  "bank-feed-waiting",
  // An inbox PDF no rule places (the inbox organizer), by the sha256 of its bytes.
  "inbox-pdf-unplaced",
  // A card statement on file no check verified and the owner did not accept (the parsed statements import), by card, currency and billing month.
  "card-statement-unverified",
  // A card statement on file the server left out: refused, or waiting for another one of its card (the parsed
  // statements import), by card, currency and close.
  "card-statement-held",
  // Two card accounts that are, or may be, one card whose plastic was replaced (the parsed statements import), by both plastics.
  "card-account-split",
  // A cartola filed and not imported yet: refused, unreadable or not sent (the cartola imports), by account and document.
  "cartola-pending",
  // Past months' cartolas the bank's site did not serve when asked (the Santander session), by step and account.
  "cartola-month-unserved",
  // A bank's yearly deposit certificate the server refused or that does not read (the certificates import), by file.
  "deposit-certificate-pending",
  // A past income year whose deposit certificate the bank neither gave nor denied (the Santander session), by year.
  "deposit-certificate-missing",
  // Payslips not booked: a layout the parser does not know, a scan, one that does not add up (the payslips import), by fault.
  "payslip-unread",
  // A MetLife receipt mail that does not decode (the MetLife receipts step), by mail.
  "metlife-receipt-undecoded",
  // A broker's mails that were not booked: those a person must settle, those that wait, those no template reads
  // (the broker mail imports), by broker.
  "broker-mail-review",
  // Old dividends a broker's statement prints and the ledger has no record of (the Fintual Acciones
  // breakdowns step), by broker.
  "broker-dividend-gap",
  // Fintual's mails name goals and no certificado de transacciones is on file: only the person can ask Fintual for it
  // (the certificado import), by broker.
  "fintual-certificado-missing",
  // What a crypto exchange's history does not state: the network fee of a send, where a coin received came from
  // (the Buda history import), by exchange.
  "exchange-history-gap",
  // Old mails the first read of an inbox could not read and set aside (every mail step), by step.
  "mail-first-read-skipped",
  // The SEC's issuer records left unread: no contact e-mail to name to it (the SEC issuers step).
  "sec-contact-missing",
  // A backup grown past its notice threshold (the database mail; the cfraser full copy).
  "backup-db-mail-size",
  "backup-cfraser-size",
  // A Tesorería payment the contribuciones task left for a person (server task).
  "contribuciones-unfiled",
] as const;
export type IngestNoticeFamily = (typeof INGEST_NOTICE_FAMILIES)[number];

export const INGEST_NOTICE_KEY_PREFIX = "ingest-notice:";
const SUBJECT_PATTERN = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const KEY_PATTERN = new RegExp(`^${INGEST_NOTICE_KEY_PREFIX}(${INGEST_NOTICE_FAMILIES.join("|")}):([a-z0-9][a-z0-9_-]{0,39})$`);

/** The condition key of one keyed notice. Throws on a subject outside the pattern (an amount, free text). */
export function ingestNoticeConditionKey(family: IngestNoticeFamily, subject: string): string {
  if (!(INGEST_NOTICE_FAMILIES as readonly string[]).includes(family)) throw new Error(`unknown ingest notice family: ${family}`);
  if (!SUBJECT_PATTERN.test(subject)) throw new Error(`ingest notice subject «${subject}» is not lowercase letters, digits, - and _ (at most 40)`);
  return `${INGEST_NOTICE_KEY_PREFIX}${family}:${subject}`;
}

/**
 * A subject from names read off a source (a card's printed number, a contract): lowercased, every
 * character outside the pattern dropped, cut to 40; `unnamed` when nothing is left. Total, so a
 * notice never fails the import that reports it.
 */
export function ingestNoticeSubject(...parts: string[]): string {
  const s = parts
    .map((p) => p.toLowerCase().replace(/[^a-z0-9_]/g, ""))
    .filter((p) => p !== "")
    .join("-")
    .replace(/^[-_]+/, "")
    .slice(0, 40);
  return s === "" ? "unnamed" : s;
}

/** The `card-statement-unverified` subject of one statement: the ingest raises it, the server finds the statement by it. */
export function unverifiedStatementNoticeSubject(accountId: number, statement: { card_last4: string | null; currency: string; billing_month: string }): string {
  return ingestNoticeSubject(statement.card_last4 ?? `account${accountId}`, statement.currency, statement.billing_month);
}

/** The subject of a keyed notice's key, or null when the key is not one. */
export function ingestNoticeSubjectOfKey(key: string): string | null {
  return KEY_PATTERN.exec(key)?.[2] ?? null;
}

/** The family of a keyed notice's key, or null when the key is not one. */
export function ingestNoticeFamilyOfKey(key: string): IngestNoticeFamily | null {
  const m = KEY_PATTERN.exec(key);
  return m ? (m[1] as IngestNoticeFamily) : null;
}

/** The notification title of a keyed notice of `family`. */
export function ingestNoticeTitle(family: IngestNoticeFamily): string {
  return `Ingest notice: ${INGEST_NOTICE_FAMILY_TITLES[family]}`;
}

const INGEST_NOTICE_FAMILY_TITLES: Record<IngestNoticeFamily, string> = {
  "santander-card-listing": "Santander card listing short",
  "lider-card-listing": "Lider BCI card listing short",
  "santander-card-statement": "Santander statement not read",
  "santander-checking-usd": "Santander USD account not reached",
  "racional-detail": "Racional detail not read",
  "racional-held": "Racional movements without an account",
  "racional-unread": "Racional movements not read whole",
  "racional-portfolio-shares": "Racional portfolio purchase without its shares",
  "payment-receipt-waiting": "card payment waiting for its bank statement",
  "santander-statement-waiting": "Santander statement waiting for its card",
  "bank-feed-waiting": "bank listing waiting for its account",
  "inbox-pdf-unplaced": "inbox PDF no rule places",
  "card-statement-unverified": "card statement not verified",
  "card-statement-held": "card statement not imported",
  "card-account-split": "two accounts for one card",
  "cartola-pending": "cartola not imported",
  "cartola-month-unserved": "past cartolas not obtained",
  "deposit-certificate-pending": "deposit certificate not imported",
  "deposit-certificate-missing": "deposit certificate not obtained",
  "payslip-unread": "payslips not booked",
  "metlife-receipt-undecoded": "MetLife receipt not read",
  "broker-mail-review": "broker mail not booked",
  "broker-dividend-gap": "old dividends missing from history",
  "fintual-certificado-missing": "Fintual's transaction certificate not requested",
  "exchange-history-gap": "coin moves the exchange's history leaves open",
  "mail-first-read-skipped": "old mail not read",
  "sec-contact-missing": "SEC contact e-mail not set",
  "backup-db-mail-size": "database backup mail size",
  "backup-cfraser-size": "cfraser backup size",
  "contribuciones-unfiled": "contribuciones payment not filed",
};

/** Bound of a notice's `facts`; a longer list is left out whole, never cut. */
export const INGEST_NOTICE_FACTS_MAX = 2000;

export const ingestKeyedNoticeSchema = z
  .object({
    key: z.string().regex(KEY_PATTERN, { message: "not an ingest-notice key of a known family" }),
    text: z.string().min(1).max(INGEST_RUN_STEP_LINE_MAX),
    /**
     * What the notice is made of, item by item, whole (the text may cut its list): closed by hand, it is
     * raised again only when an item is added. Left out, it comes back on the next run that lists it.
     */
    facts: z.array(z.string().min(1).max(200)).min(1).max(INGEST_NOTICE_FACTS_MAX).optional(),
  })
  .strict();
export type IngestKeyedNotice = z.infer<typeof ingestKeyedNoticeSchema>;

const ingestNoticeScopeSchema = z
  .object({
    family: z.enum(INGEST_NOTICE_FAMILIES),
    /** The subjects judged: those starting with one of these (a card's `<last4>-`). */
    subject_prefixes: z.array(z.string().regex(/^[a-z0-9][a-z0-9_-]{0,39}$/)).min(1).max(INGEST_RUN_STEP_NOTICES_MAX),
  })
  .strict();

/**
 * What a step judged this run: the families it evaluated, and the keyed notices that stand. Every
 * notice's family is among `families`, each key listed once. `scopes` (optional) narrows a family
 * to the subjects the step looked at — a card listing judges the cards it lists, not the issuer's
 * others —; a family without a scope was judged for every subject.
 */
export const ingestKeyedNoticesSchema = z
  .object({
    families: z.array(z.enum(INGEST_NOTICE_FAMILIES)).min(1),
    scopes: z.array(ingestNoticeScopeSchema).max(INGEST_NOTICE_FAMILIES.length).optional(),
    notices: z.array(ingestKeyedNoticeSchema).max(INGEST_RUN_STEP_NOTICES_MAX),
  })
  .strict()
  .superRefine((k, ctx) => {
    const judged = new Set<string>(k.families);
    const seen = new Set<string>();
    for (const [i, n] of k.notices.entries()) {
      const family = ingestNoticeFamilyOfKey(n.key);
      if (family == null || !judged.has(family)) {
        ctx.addIssue({ code: "custom", path: ["notices", i, "key"], message: `${n.key} is of a family the step did not judge` });
      } else if (!keyedNoticesJudge(k, n.key)) {
        ctx.addIssue({ code: "custom", path: ["notices", i, "key"], message: `${n.key} is outside the subjects the step judged` });
      }
      if (seen.has(n.key)) ctx.addIssue({ code: "custom", path: ["notices", i, "key"], message: `${n.key} listed twice` });
      seen.add(n.key);
    }
    const scoped = new Set<string>();
    for (const [i, sc] of (k.scopes ?? []).entries()) {
      if (!judged.has(sc.family)) ctx.addIssue({ code: "custom", path: ["scopes", i, "family"], message: `${sc.family} is scoped but not judged` });
      if (scoped.has(sc.family)) ctx.addIssue({ code: "custom", path: ["scopes", i, "family"], message: `${sc.family} scoped twice` });
      scoped.add(sc.family);
    }
  });
export type IngestKeyedNotices = z.infer<typeof ingestKeyedNoticesSchema>;

/** Whether the judgment `k` covers `key`: its family was judged, and its subject is in the family's scope (if any). */
export function keyedNoticesJudge(k: Pick<IngestKeyedNotices, "families" | "scopes">, key: string): boolean {
  const family = ingestNoticeFamilyOfKey(key);
  const subject = ingestNoticeSubjectOfKey(key);
  if (family == null || subject == null || !k.families.includes(family)) return false;
  const scope = k.scopes?.find((sc) => sc.family === family);
  return scope == null || scope.subject_prefixes.some((p) => subject.startsWith(p));
}

/**
 * Two judgments of one step merged (a command's children report to the same file): families
 * united, notices added up, a key listed twice kept once (the first text).
 */
export function mergeKeyedNotices(a: IngestKeyedNotices | undefined, b: IngestKeyedNotices | undefined): IngestKeyedNotices | undefined {
  if (!a) return b;
  if (!b) return a;
  const families = [...new Set([...a.families, ...b.families])];
  // A family judged whole on either side is judged whole; else its scopes add up.
  const scopes: NonNullable<IngestKeyedNotices["scopes"]> = [];
  for (const family of families) {
    const sides = [a, b].filter((k) => k.families.includes(family)).map((k) => k.scopes?.find((sc) => sc.family === family));
    if (sides.some((sc) => sc == null)) continue;
    scopes.push({ family, subject_prefixes: [...new Set(sides.flatMap((sc) => sc!.subject_prefixes))] });
  }
  const notices: IngestKeyedNotice[] = [];
  const seen = new Set<string>();
  for (const n of [...a.notices, ...b.notices]) {
    if (seen.has(n.key)) continue;
    seen.add(n.key);
    notices.push(n);
  }
  return { families, ...(scopes.length > 0 ? { scopes } : {}), notices };
}
