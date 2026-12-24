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
import type { MailInbox } from "../email/emailConfig.js";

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

/** The name of a file's sealed form (xz, then openssl): `<name>.xz.enc`. */
export function archiveFileName(plainName: string): string {
  return `${plainName}.xz.enc`;
}

/** The config bundle sent beside a snapshot: a tar named after the snapshot's stamp. */
export function configBundleName(snapshotName: string): string {
  return `config-${path.basename(snapshotName, ".db")}.tar`;
}

/** How one attachment was made: the mail states it, so the copy opens without the repo. */
export type SealedFacts = {
  /** The plain file's name (the snapshot, the config tar); the attachment is `archiveFileName(plainName)`. */
  plainName: string;
  /** sha256 of the plain file (hex). */
  plainSha256: string;
  plainBytes: number;
  /** sha256 of the encrypted attachment (hex). */
  archiveSha256: string;
  archiveBytes: number;
  pbkdf2Iterations: number;
};

/** One attachment of the mail: what it is, how it was made, its bytes. */
export type SealedPart = { facts: SealedFacts; archive: Buffer; what: string };

/** The exact commands that turn an attachment back into its plain file (a tar is also unpacked). */
export function restoreCommands(facts: SealedFacts): string[] {
  const file = archiveFileName(facts.plainName);
  const xzFile = file.replace(/\.enc$/, "");
  return [
    `openssl enc -d -aes-256-cbc -md sha256 -pbkdf2 -iter ${facts.pbkdf2Iterations} -in '${file}' -out '${xzFile}'`,
    `xz -d '${xzFile}'`,
    `shasum -a 256 '${facts.plainName}'   # must print ${facts.plainSha256}`,
    ...(facts.plainName.endsWith(".tar") ? [`tar -xf '${facts.plainName}'`] : []),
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
 * The whole mail (RFC 5322, CRLF): a text part saying what each attachment is and how to open it,
 * then the attachments in order (the snapshot first) as `application/octet-stream`. From and To are
 * the account itself.
 */
export function buildBackupMessage(opts: {
  address: string;
  snapshotName: string;
  parts: readonly SealedPart[];
  date: Date;
  boundary?: string;
  messageId?: string;
}): string {
  const { address, snapshotName, parts, date } = opts;
  if (parts.length === 0) throw new Error("db backup mail: a mail with no attachment");
  for (const p of parts) {
    if (p.archive.length !== p.facts.archiveBytes) throw new Error(`db backup mail: ${p.facts.plainName} is ${p.archive.length} bytes sealed, its facts say ${p.facts.archiveBytes}`);
  }
  const boundary = opts.boundary ?? `nw-backup-${randomBytes(12).toString("hex")}`;
  const at = address.lastIndexOf("@");
  if (at < 1) throw new Error(`db backup mail: "${address}" is not a mail address`);
  const domain = address.slice(at + 1);
  const messageId = opts.messageId ?? `<db-backup-${randomBytes(12).toString("hex")}@${domain}>`;
  const text = [
    `Encrypted copy of the nw-tracker database snapshot ${snapshotName}, with the server's config files.`,
    "",
    ...parts.flatMap((p) => [
      `${p.what}: ${p.facts.plainName}, ${p.facts.plainBytes} bytes, sha256 ${p.facts.plainSha256}`,
      `Attachment ${archiveFileName(p.facts.plainName)}: ${p.facts.archiveBytes} bytes, sha256 ${p.facts.archiveSha256}`,
      "",
    ]),
    "Each is xz-compressed, then encrypted with openssl (AES-256-CBC, key from the passphrase by PBKDF2-SHA256).",
    `The passphrase is the Keychain item "${DB_BACKUP_KEYCHAIN_SERVICE}" on the server, and in the password manager.`,
    "To restore (openssl asks for the passphrase):",
    "",
    ...parts.flatMap((p) => [...restoreCommands(p.facts).map((c) => `  ${c}`), ""]),
    "The cfraser/ documents are in Google Drive (folder nw-tracker-cfraser-backups), sealed the same way with the same passphrase.",
    "Rebuilding the whole server from these copies: docs/restore.md in the repository.",
  ].join(CRLF);
  return [
    `From: ${address}`,
    `To: ${address}`,
    `Subject: ${backupSubject(snapshotName)}`,
    `Date: ${date.toUTCString().replace("GMT", "+0000")}`,
    `Message-ID: ${messageId}`,
    `${DB_BACKUP_SNAPSHOT_HEADER}: ${snapshotName}`,
    "MIME-Version: 1.0",
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    "",
    `--${boundary}`,
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: 7bit",
    "",
    text,
    ...parts.flatMap((p) => {
      const file = archiveFileName(p.facts.plainName);
      return [
        `--${boundary}`,
        `Content-Type: application/octet-stream; name="${file}"`,
        `Content-Disposition: attachment; filename="${file}"`,
        "Content-Transfer-Encoding: base64",
        "",
        base64Lines(p.archive),
      ];
    }),
    `--${boundary}--`,
    "",
  ].join(CRLF);
}

/**
 * The attachment sha256s a backup mail's text part states (`buildBackupMessage`), in attachment
 * order: attachment N of the mail is MIME part N + 1.
 */
export function statedArchiveSha256s(text: string): string[] {
  return [...text.matchAll(/^Attachment \S+: \d+ bytes, sha256 ([0-9a-f]{64})\s*$/gm)].map((m) => {
    const sha = m[1];
    if (sha == null) throw new Error("db backup mail: an attachment line without its sha256");
    return sha;
  });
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

/** The inbox that keeps the backup: the first of the config, which must be Gmail (the copies go into one of its labels). */
export function backupInbox(inboxes: readonly MailInbox[]): MailInbox {
  const [inbox] = inboxes;
  if (!inbox) throw new Error("db backup mail: no inbox configured");
  if (inbox.provider !== "gmail") {
    throw new Error(`db backup mail: the first inbox of email-fetch.json is ${inbox.address} (${inbox.provider}); list a Gmail inbox first for the backup`);
  }
  return inbox;
}
