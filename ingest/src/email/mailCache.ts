/**
 * The on-disk cache of archived mails: one file per mail under `cfraser/mail-cache/<cache key>/`, so
 * a window read, and a mail stream's reads (`mailCursor.ts`, whose bootstrap is a window), download
 * and decode only the mails they have not seen. It is a local copy of
 * Gmail, not app state: a dry run reads and writes it like any run, and deleting it only costs
 * downloads.
 *
 * - The cache key is the archive's `dir` and `label` as slugs: every archive call already names both,
 *   and no two sources share the pair (a label is per sender, the dir per feature).
 * - An entry is the `ArchivedMail` as built before `keep`, so a changed `keep` still works.
 * - Entries are keyed by the mail's Message-ID. A mail without one is keyed by the inbox's address
 *   and the mailbox's UIDVALIDITY and UID; a UIDVALIDITY change makes those few download again (harmless: their
 *   `message_id` is `nomid-<hash of the raw source>`, `fallbackMessageId`, the same in
 *   every mailbox generation; entries cached before that keep the `uid-<uid>` they were built with).
 * - Last seen = the file's mtime, touched whenever a search returns the mail; an entry no search
 *   returned for `MAIL_CACHE_KEEP_DAYS` is deleted at the end of the archive call.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ensureDir, resolveCfraserDir, writeFileAtomic } from "../paths.js";

/** The part of an archived mail the cache looks at (the rest is stored as is; `mailFetcher.ts` types it). */
type CachedMail = { attachments?: { filename: string; file: string; text: string }[]; links?: string[] };

export const MAIL_CACHE_KEEP_DAYS = 120;

/**
 * The shape and extraction of a cached mail. An entry stores the text as extracted when it was
 * downloaded (`decodedBodyText`, the attachments' `pdftotext -layout`), so a change to that
 * extraction must bump this: entries of another format read as missing and download again.
 */
export const MAIL_CACHE_FORMAT = 1;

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
   * The cached mail, marked as seen now; null when there is none, its attachment file is gone, or the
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
    const now = new Date();
    fs.utimesSync(file, now, now);
    if (!wantsAttachments && mail.attachments) {
      const { attachments: _dropped, ...rest } = mail;
      return rest as T;
    }
    return mail;
  }

  write(id: string, mail: CachedMail): void {
    ensureDir(this.dir);
    writeFileAtomic(this.fileFor(id), `${JSON.stringify({ id, format: MAIL_CACHE_FORMAT, mail })}\n`);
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
        if (entry.format !== MAIL_CACHE_FORMAT) throw new Error(`${file}: a cached mail of format ${String(entry.format)}, this version reads ${MAIL_CACHE_FORMAT}`);
        const lost = entry.mail.attachments?.find((a) => !fs.existsSync(a.file));
        if (lost) throw new Error(`${file}: its attachment ${lost.file} is missing`);
        return { file, mail: entry.mail };
      });
  }

  /** Delete the entries no search returned for `MAIL_CACHE_KEEP_DAYS`; the number deleted. */
  prune(now = Date.now()): number {
    if (!fs.existsSync(this.dir)) return 0;
    let removed = 0;
    for (const name of fs.readdirSync(this.dir)) {
      if (!name.endsWith(".json")) continue;
      const file = path.join(this.dir, name);
      if (now - fs.statSync(file).mtimeMs > MAIL_CACHE_KEEP_DAYS * 86_400_000) {
        fs.rmSync(file);
        removed++;
      }
    }
    return removed;
  }
}
