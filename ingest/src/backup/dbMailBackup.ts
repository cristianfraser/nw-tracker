/**
 * The database copy that leaves the machine (docs/verification-layers-plan.md, wave 7 item 1): the
 * newest server snapshot, compressed and encrypted (`dbBackupArchive.ts`), kept as a mail in a Gmail
 * label of the configured account (`dbMailBackupMain.ts`). The pure parts live here: which snapshot,
 * the mail's subject and MIME text, and which mails the retention rule keeps.
 *
 * A mail names its snapshot in the subject and in the `X-NW-Tracker-Snapshot` header, so a rerun (a
 * dropped connection, Run now, a unit run) finds the copy it already sent and sends nothing, and the
 * label is pruned by the same rule as the server's snapshot folders (`planSnapshotRetention`: one per
 * day for 30 days, then one per month).
 */
import { randomBytes } from "node:crypto";
import path from "node:path";
import { planSnapshotRetention } from "nw-tracker-contracts/formats/snapshotRetention";

/** The Gmail label (an IMAP mailbox) the copies live in; created on the first send. */
export const DB_BACKUP_LABEL = "nw-tracker-backups";
/** The Keychain item holding the encryption passphrase (account `DB_BACKUP_KEYCHAIN_ACCOUNT`). */
export const DB_BACKUP_KEYCHAIN_SERVICE = "nw-tracker-db-backup";
export const DB_BACKUP_KEYCHAIN_ACCOUNT = "passphrase";
export const DB_BACKUP_SNAPSHOT_HEADER = "X-NW-Tracker-Snapshot";
/** Days with one copy each before the monthly copies (the server's own rule, `DB_BACKUP_KEEP`). */
export const DB_BACKUP_DAILY_DAYS = 30;
/** The newest snapshot may be this old; older means the server's daily backup stopped. */
export const DB_BACKUP_MAX_SNAPSHOT_AGE_MS = 30 * 3_600_000;
/** An encoded mail past this is a step notice: Gmail refuses large messages, and the database grows. */
export const DB_BACKUP_NOTICE_BYTES = 15 * 1024 * 1024;

/** The stamp every snapshot file opens with (`dbSnapshot.ts`). */
const SNAPSHOT_NAME_RE = /^\d{8}-\d{6}-[A-Za-z0-9._-]+\.db$/;
const SUBJECT_PREFIX = "nw-tracker database ";

export type SnapshotFile = { name: string; mtimeMs: number };

/**
 * The snapshot to send: the newest stamped file of any label (a `before-deploy-<sha>` copy is as
 * whole as an `auto-daily` one). No snapshot, or a newest one older than the limit, throws: the copy
 * that leaves the machine must never quietly be an old one.
 */
export function pickSnapshot(files: readonly SnapshotFile[], nowMs: number): SnapshotFile {
  const stamped = files.filter((f) => SNAPSHOT_NAME_RE.test(f.name));
  const newest = stamped.reduce<SnapshotFile | null>((a, f) => (a == null || f.name > a.name ? f : a), null);
  if (newest == null) throw new Error("db backup mail: no database snapshot in the snapshots folder (is the server's daily backup on?)");
  const ageMs = nowMs - newest.mtimeMs;
  if (ageMs > DB_BACKUP_MAX_SNAPSHOT_AGE_MS) {
    throw new Error(
      `db backup mail: the newest snapshot ${newest.name} is ${Math.round(ageMs / 3_600_000)} h old (limit ${DB_BACKUP_MAX_SNAPSHOT_AGE_MS / 3_600_000} h): the server's daily backup has stopped`
    );
  }
  return newest;
}

export function backupSubject(snapshotName: string): string {
  return `${SUBJECT_PREFIX}${snapshotName}`;
}

/** The snapshot a stored backup mail names, from its subject; null for any other mail in the label. */
export function snapshotOfSubject(subject: string | undefined): string | null {
  if (!subject?.startsWith(SUBJECT_PREFIX)) return null;
  const name = subject.slice(SUBJECT_PREFIX.length).trim();
  return SNAPSHOT_NAME_RE.test(name) ? name : null;
}

/** The attachment's file name: the snapshot's, with what was done to it. */
export function archiveFileName(snapshotName: string): string {
  return `${path.basename(snapshotName, ".db")}.db.xz.enc`;
}

/** How the archive was made: the mail states it, so the copy opens without the repo. */
export type ArchiveFacts = {
  snapshotName: string;
  /** sha256 of the snapshot as on disk (hex). */
  plainSha256: string;
  plainBytes: number;
  /** sha256 of the encrypted attachment (hex). */
  archiveSha256: string;
  archiveBytes: number;
  pbkdf2Iterations: number;
};

/** The exact commands that turn the attachment back into the database file. */
export function restoreCommands(facts: ArchiveFacts): string[] {
  const file = archiveFileName(facts.snapshotName);
  return [
    `openssl enc -d -aes-256-cbc -md sha256 -pbkdf2 -iter ${facts.pbkdf2Iterations} -in '${file}' -out '${file.replace(/\.enc$/, "")}'`,
    `xz -d '${file.replace(/\.enc$/, "")}'`,
    `shasum -a 256 '${facts.snapshotName}'   # must print ${facts.plainSha256}`,
  ];
}

const CRLF = "\r\n";

/** Base64 in 76-column lines, as MIME wants it. */
function base64Lines(content: Buffer): string {
  const b64 = content.toString("base64");
  const lines: string[] = [];
  for (let i = 0; i < b64.length; i += 76) lines.push(b64.slice(i, i + 76));
  return lines.join(CRLF);
}

/**
 * The whole mail (RFC 5322, CRLF): a text part saying what the attachment is and how to open it, and
 * the encrypted archive as `application/octet-stream`. From and To are the account itself.
 */
export function buildBackupMessage(opts: { address: string; facts: ArchiveFacts; archive: Buffer; date: Date; boundary?: string; messageId?: string }): string {
  const { address, facts, archive, date } = opts;
  if (archive.length !== facts.archiveBytes) throw new Error(`db backup mail: the archive is ${archive.length} bytes, its facts say ${facts.archiveBytes}`);
  const boundary = opts.boundary ?? `nw-backup-${randomBytes(12).toString("hex")}`;
  const at = address.lastIndexOf("@");
  if (at < 1) throw new Error(`db backup mail: "${address}" is not a mail address`);
  const domain = address.slice(at + 1);
  const messageId = opts.messageId ?? `<db-backup-${randomBytes(12).toString("hex")}@${domain}>`;
  const file = archiveFileName(facts.snapshotName);
  const text = [
    `Encrypted copy of the nw-tracker database snapshot ${facts.snapshotName}.`,
    "",
    `Snapshot: ${facts.plainBytes} bytes, sha256 ${facts.plainSha256}`,
    `Attachment ${file}: ${facts.archiveBytes} bytes, sha256 ${facts.archiveSha256}`,
    "",
    "xz-compressed, then encrypted with openssl (AES-256-CBC, key from the passphrase by PBKDF2-SHA256).",
    `The passphrase is the Keychain item "${DB_BACKUP_KEYCHAIN_SERVICE}" on the server, and in the password manager.`,
    "To restore (openssl asks for the passphrase):",
    "",
    ...restoreCommands(facts).map((c) => `  ${c}`),
    "",
  ].join(CRLF);
  return [
    `From: ${address}`,
    `To: ${address}`,
    `Subject: ${backupSubject(facts.snapshotName)}`,
    `Date: ${date.toUTCString().replace("GMT", "+0000")}`,
    `Message-ID: ${messageId}`,
    `${DB_BACKUP_SNAPSHOT_HEADER}: ${facts.snapshotName}`,
    "MIME-Version: 1.0",
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    "",
    `--${boundary}`,
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: 7bit",
    "",
    text,
    `--${boundary}`,
    `Content-Type: application/octet-stream; name="${file}"`,
    `Content-Disposition: attachment; filename="${file}"`,
    "Content-Transfer-Encoding: base64",
    "",
    base64Lines(archive),
    `--${boundary}--`,
    "",
  ].join(CRLF);
}

/** The archive sha256 a backup mail's text part states (`buildBackupMessage`), or null. */
export function statedArchiveSha256(text: string): string | null {
  const m = /^Attachment \S+: \d+ bytes, sha256 ([0-9a-f]{64})\s*$/m.exec(text);
  return m?.[1] ?? null;
}

/** A backup mail in the label: its UID and the snapshot its subject names. */
export type StoredBackup = { uid: number; snapshotName: string };

/**
 * Which backup mails to keep and which to move to Trash: the server's rule over the snapshot names
 * (the newest per day for `DB_BACKUP_DAILY_DAYS` days, then per month; the newest always stays).
 * Two mails naming one snapshot keep the first (lowest UID) and drop the rest.
 */
export function planBackupPruning(stored: readonly StoredBackup[], todayYmd: string): { keep: StoredBackup[]; trash: StoredBackup[] } {
  const firstByName = new Map<string, StoredBackup>();
  for (const s of [...stored].sort((a, b) => a.uid - b.uid)) if (!firstByName.has(s.snapshotName)) firstByName.set(s.snapshotName, s);
  const plan = planSnapshotRetention([...firstByName.keys()], todayYmd, DB_BACKUP_DAILY_DAYS);
  const keepNames = new Set(plan.keep);
  const keep = [...firstByName.values()].filter((s) => keepNames.has(s.snapshotName));
  const keepUids = new Set(keep.map((s) => s.uid));
  return { keep, trash: stored.filter((s) => !keepUids.has(s.uid)) };
}
