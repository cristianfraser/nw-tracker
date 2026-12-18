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
  "backup-db-mail-size": "database backup mail size",
  "backup-cfraser-size": "cfraser backup size",
  "contribuciones-unfiled": "contribuciones payment not filed",
};

export const ingestKeyedNoticeSchema = z
  .object({
    key: z.string().regex(KEY_PATTERN, { message: "not an ingest-notice key of a known family" }),
    text: z.string().min(1).max(INGEST_RUN_STEP_LINE_MAX),
  })
  .strict();
export type IngestKeyedNotice = z.infer<typeof ingestKeyedNoticeSchema>;

/**
 * What a step judged this run: the families it evaluated, and the keyed notices that stand. Every
 * notice's family is among `families`, each key listed once.
 */
export const ingestKeyedNoticesSchema = z
  .object({
    families: z.array(z.enum(INGEST_NOTICE_FAMILIES)).min(1),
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
      }
      if (seen.has(n.key)) ctx.addIssue({ code: "custom", path: ["notices", i, "key"], message: `${n.key} listed twice` });
      seen.add(n.key);
    }
  });
export type IngestKeyedNotices = z.infer<typeof ingestKeyedNoticesSchema>;

/**
 * Two judgments of one step merged (a command's children report to the same file): families
 * united, notices added up, a key listed twice kept once (the first text).
 */
export function mergeKeyedNotices(a: IngestKeyedNotices | undefined, b: IngestKeyedNotices | undefined): IngestKeyedNotices | undefined {
  if (!a) return b;
  if (!b) return a;
  const families = [...new Set([...a.families, ...b.families])];
  const notices: IngestKeyedNotice[] = [];
  const seen = new Set<string>();
  for (const n of [...a.notices, ...b.notices]) {
    if (seen.has(n.key)) continue;
    seen.add(n.key);
    notices.push(n);
  }
  return { families, notices };
}
