/**
 * The on-disk cache of archived mails: one file per mail under `cfraser/mail-cache/<cache key>/`, so
 * a window read, and a mail stream's reads (`mailCursor.ts`, whose bootstrap is a window), download
 * and decode only the mails they have not seen. It is not app state: a dry run reads and writes it like any run.
 *
 * It is also what a document replay reads instead of the mailbox, so an entry is never deleted, whatever becomes of
 * the mail: the mailbox may lose it. A normal run looks up by its key each mail a search returned and never lists the
 * folder, so an old entry costs its reads nothing and brings no mail back; one that a search returns again is not new
 * (an entry gone would be downloaded, and counted as new).
 *
 * - The cache key is the archive's `dir` and `label` as slugs: every archive call already names both,
 *   and no two sources share the pair (a label is per sender, the dir per feature).
 * - An entry is the `ArchivedMail` as built before `keep`, so a changed `keep` still works.
 * - Entries are keyed by the mail's Message-ID. A mail without one is keyed by the inbox's address
 *   and the mailbox's UIDVALIDITY and UID; a UIDVALIDITY change makes those few download again (harmless: their
 *   `message_id` is `nomid-<hash of the raw source>`, `fallbackMessageId`, the same in
 *   every mailbox generation; entries cached before that keep the `uid-<uid>` they were built with).
 * - The text is kept, and read by the decoders, without tokens and without the query of its addresses. The links a
 *   source asked for stay whole: they are what it reads (a purchase's id).
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { resolveCfraserDir, writeFileAtomic } from "../paths.js";
import { maskTokens } from "../trace.js";

/** The part of an archived mail the cache looks at (the rest is stored as is; `mailFetcher.ts` types it). */
type CachedMail = { text: string; attachments?: { filename: string; file: string; text: string }[]; links?: string[] };

/**
 * The shape and extraction of a cached mail. An entry stores the text as extracted when it was
 * downloaded (`decodedBodyText`, the attachments' `pdftotext -layout`), so a change to that
 * extraction must bump this: entries of another format read as missing and download again. Those
 * whose mail no search returns stay as they are, and a replay reads them (`stored`): one that changes
 * the shape must keep `stored` reading the older ones.
 */
export const MAIL_CACHE_FORMAT = 1;

/** A mail's text as it is kept. */
function withoutSecrets(text: string): string {
  return maskTokens(text).replace(/(https?:\/\/[^\s<>"?#\])]+)[?#][^\s<>"\])]*/gi, "$1");
}

function slug(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

export class MailCache {
  readonly dir: string;

  constructor(archiveDir: string, label: string) {
    this.dir = path.join(resolveCfraserDir(), "mail-cache", `${slug(archiveDir)}__${slug(label)}`);
  }

  /** The entry key of a mail: its Message-ID, else the mailbox's UIDVALIDITY + UID. */
  static entryId(messageId: string | undefined, uidValidity: string | undefined, uid: number): string {
    if (messageId) return `mid:${messageId}`;
    if (!uidValidity) throw new Error(`mail ${uid} has no Message-ID and the mailbox reports no UIDVALIDITY`);
    return `uid:${uidValidity}:${uid}`;
  }

  private fileFor(id: string): string {
    return path.join(this.dir, `${createHash("sha1").update(id).digest("hex")}.json`);
  }

  /**
   * The cached mail; null when there is none, its attachment file is gone, or the
   * read wants the mail's links and the entry was stored without them.
   */
  read<T extends CachedMail>(id: string, wantsAttachments: boolean, wantsLinks = false): T | null {
    const file = this.fileFor(id);
    if (!fs.existsSync(file)) return null;
    // json-ok: this cache wrote the entry (write above); id and format are checked below
    const entry = JSON.parse(fs.readFileSync(file, "utf8")) as { id: string; format?: number; mail: T };
    if (entry.id !== id) throw new Error(`${file} holds ${entry.id}, not ${id}`);
    if (entry.format !== MAIL_CACHE_FORMAT) return null;
    const mail = entry.mail;
    if (wantsAttachments && !mail.attachments) return null;
    if (wantsLinks && !mail.links) return null;
    if (mail.attachments?.some((a) => !fs.existsSync(a.file))) return null;
    if (!wantsAttachments && mail.attachments) {
      const { attachments: _dropped, ...rest } = mail;
      return rest as T;
    }
    return mail;
  }

  /** Keeps the mail and returns it as kept. */
  write<T extends CachedMail>(id: string, mail: T): T {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    // Entries and folders of before 2026-12-29 are readable by others: closed here for all of them.
    fs.chmodSync(path.dirname(this.dir), 0o700);
    const kept = { ...mail, text: withoutSecrets(mail.text) };
    writeFileAtomic(this.fileFor(id), `${JSON.stringify({ id, format: MAIL_CACHE_FORMAT, mail: kept })}\n`, 0o600);
    return kept;
  }

  /** Every mail of the cache with its entry's file: what a document replay reads instead of the mailbox. */
  stored<T extends CachedMail>(): { file: string; mail: T }[] {
    if (!fs.existsSync(this.dir)) return [];
    return fs
      .readdirSync(this.dir)
      .filter((name) => name.endsWith(".json"))
      .map((name) => {
        const file = path.join(this.dir, name);
        // json-ok: this cache wrote the entry (write above); the format is checked below
        const entry = JSON.parse(fs.readFileSync(file, "utf8")) as { format?: number; mail: T };
        if (entry.format === undefined || entry.format > MAIL_CACHE_FORMAT) throw new Error(`${file}: a cached mail of format ${String(entry.format)}, this version reads up to ${MAIL_CACHE_FORMAT}`);
        const lost = entry.mail.attachments?.find((a) => !fs.existsSync(a.file));
        if (lost) throw new Error(`${file}: its attachment ${lost.file} is missing`);
        return { file, mail: entry.mail };
      });
  }
}
