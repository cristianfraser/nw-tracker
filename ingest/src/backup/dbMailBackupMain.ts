/**
 * Keep an encrypted copy of the newest database snapshot in Gmail (docs/verification-layers-plan.md,
 * wave 7 item 1): the one copy of the database that leaves the server.
 *
 *   npm run backup:db-mail -w nw-tracker-ingest              # nightly (daily poll, unit «Database backup mail»)
 *   … -- --dry-run                                           # archive and prove the restore, list the label; send and prune nothing
 *
 * The newest snapshot in `server/data/snapshots/` (any label; older than 30 h fails the step) is
 * compressed and encrypted (`dbBackupArchive.ts`, passphrase in the Keychain item
 * `nw-tracker-db-backup` / `passphrase`, also kept in the password manager), proven to restore; so is
 * a tar of the config files (`.env`, `PARSERS.md`, the top-level `cfraser/*.json` and `*.md`, the Fintual goal map), and
 * both are
 * written with IMAP APPEND into the label `nw-tracker-backups` of the account in
 * `cfraser/email-fetch.json` — no mail is sent, nothing reaches the inbox. The stored attachments are
 * downloaded again and must hash like what was sent. A copy already in the label for that snapshot is
 * checked the same way and kept (a rerun sends nothing); one that does not check is moved to Trash and
 * sent again. Then the label is pruned to one copy per day for 30 days and one per month before
 * (moved to Trash, which Gmail empties after 30 days), and listed again to see it holds what was kept.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ImapFlow } from "imapflow";
import { loadBrokerEmailConfig } from "../email/emailConfig.js";
import { withMailSession } from "../email/imapSession.js";
import { readKeychainSecret } from "../keychain.js";
import { log } from "../log.js";
import { resolveRepoRoot } from "../paths.js";
import { reportKeyedNotices, reportStepResult } from "../stepResult.js";
import { sealConfigBundle, sealFile } from "./dbBackupArchive.js";
import {
  DB_BACKUP_KEYCHAIN_ACCOUNT,
  DB_BACKUP_KEYCHAIN_SERVICE,
  DB_BACKUP_LABEL,
  DB_BACKUP_NOTICE_BYTES,
  buildBackupMessage,
  pickSnapshot,
  planBackupPruning,
  snapshotOfSubject,
  statedArchiveSha256s,
  type StoredBackup,
} from "./dbMailBackup.js";

const dryRun = process.argv.slice(2).includes("--dry-run");

const snapshotsDir = (): string => path.join(resolveRepoRoot(), "server", "data", "snapshots");

function chileToday(now: Date): string {
  return new Intl.DateTimeFormat("sv-SE", { timeZone: "America/Santiago" }).format(now);
}

const mb = (bytes: number): string => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

async function streamToBuffer(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer));
  return Buffer.concat(chunks);
}

/**
 * How much of a part one FETCH asks for. imapflow's default is 64 KiB, which read an 8.7 MB
 * attachment back in ~133 round trips one after another (minutes on the home server); 32 MiB is past
 * any message Gmail stores, so each part comes in one. Only the speed depends on it: a larger part
 * still arrives whole, in several FETCHes.
 */
const DOWNLOAD_CHUNK_BYTES = 32 * 1024 * 1024;

/** The backup mails in the selected label (UID + the snapshot each names); other mails are left out. */
async function listStoredBackups(client: ImapFlow): Promise<StoredBackup[]> {
  const uids = await client.search({ all: true }, { uid: true });
  if (uids === false) throw new Error(`db backup mail: the search in ${DB_BACKUP_LABEL} failed`);
  if (uids.length === 0) return [];
  const messages = await client.fetchAll(uids, { uid: true, envelope: true }, { uid: true });
  const stored: StoredBackup[] = [];
  for (const m of messages) {
    const snapshotName = snapshotOfSubject(m.envelope?.subject);
    if (snapshotName != null) stored.push({ uid: m.uid, snapshotName });
  }
  return stored;
}

/**
 * Whether a stored backup mail holds the attachments its own text describes: each attachment (MIME
 * part N + 1) downloaded and hashed against the N-th sha256 the text part (part 1) states, and, for a
 * copy just sent, the stated list equal to what was sent. Returns the problem, or null.
 */
async function storedBackupProblem(client: ImapFlow, uid: number, expectedSha256s?: readonly string[]): Promise<string | null> {
  const text = await client.download(String(uid), "1", { uid: true, chunkSize: DOWNLOAD_CHUNK_BYTES });
  const stated = statedArchiveSha256s((await streamToBuffer(text.content)).toString("utf8"));
  if (stated.length === 0) return "its text states no attachment sha256";
  if (expectedSha256s != null && stated.join(",") !== expectedSha256s.join(",")) return `its text states ${stated.join(", ")}, the mail sent ${expectedSha256s.join(", ")}`;
  for (const [i, sha] of stated.entries()) {
    const attachment = await client.download(String(uid), String(i + 2), { uid: true, chunkSize: DOWNLOAD_CHUNK_BYTES });
    const actual = createHash("sha256").update(await streamToBuffer(attachment.content)).digest("hex");
    if (actual !== sha) return `attachment ${i + 1} hashes to ${actual}, the text states ${sha}`;
  }
  return null;
}

async function trashPath(client: ImapFlow): Promise<string> {
  const trash = (await client.list()).find((b) => b.specialUse === "\\Trash");
  if (!trash) throw new Error("db backup mail: the account has no Trash mailbox (special-use \\Trash)");
  return trash.path;
}

async function main(): Promise<void> {
  const emailConfig = loadBrokerEmailConfig();
  const passphrase = readKeychainSecret(DB_BACKUP_KEYCHAIN_SERVICE, DB_BACKUP_KEYCHAIN_ACCOUNT);
  const dir = snapshotsDir();
  if (!fs.existsSync(dir)) throw new Error(`db backup mail: no snapshots folder at ${dir}`);
  const files = fs
    .readdirSync(dir)
    .filter((name) => name.endsWith(".db"))
    .map((name) => ({ name, mtimeMs: fs.statSync(path.join(dir, name)).mtimeMs }));
  const now = new Date();
  const snapshot = pickSnapshot(files, now.getTime());
  const today = chileToday(now);

  const outcome = await withMailSession(async (session) => {
    const labelExists = await session.run("list mailboxes", async (client) => (await client.list()).some((b) => b.path === DB_BACKUP_LABEL));
    if (!labelExists) {
      if (dryRun) {
        log(`db backup mail: label ${DB_BACKUP_LABEL} does not exist yet (dry run: not created)`);
      } else {
        await session.run("create label", (client) => client.mailboxCreate(DB_BACKUP_LABEL));
        log(`db backup mail: created label ${DB_BACKUP_LABEL}`);
      }
    }

    // A copy of this snapshot already stored (a rerun): checked, and kept when it holds.
    let alreadyStored = false;
    if (labelExists) {
      const keptAlready = await session.run("check stored copy", async (client) => {
        const lock = await client.getMailboxLock(DB_BACKUP_LABEL);
        try {
          for (const s of (await listStoredBackups(client)).filter((b) => b.snapshotName === snapshot.name)) {
            const problem = await storedBackupProblem(client, s.uid);
            if (problem == null) return true;
            log(`db backup mail: stored copy of ${snapshot.name} (uid ${s.uid}) does not check: ${problem}`);
            if (!dryRun) await client.messageMove(String(s.uid), await trashPath(client), { uid: true });
          }
          return false;
        } finally {
          lock.release();
        }
      });
      if (keptAlready) log(`db backup mail: ${snapshot.name} is already in ${DB_BACKUP_LABEL} and checks`);
      alreadyStored = keptAlready;
    }

    if (!alreadyStored) {
      // Sealing takes a while: the connection is closed meanwhile rather than left idle for Gmail
      // to drop, and the store below opens a fresh one.
      await session.close();
      const database = await sealFile(path.join(dir, snapshot.name), passphrase);
      const config = await sealConfigBundle(resolveRepoRoot(), snapshot.name, passphrase);
      const parts = [
        { ...database, what: "Database snapshot" },
        { facts: config.facts, archive: config.archive, what: `Config files (${config.files.length}: .env, PARSERS.md, cfraser/*.json and *.md, the Fintual goal map)` },
      ];
      const message = buildBackupMessage({ address: emailConfig.address, snapshotName: snapshot.name, parts, date: now });
      const archiveLine = `${snapshot.name}: ${mb(database.facts.plainBytes)} → ${mb(database.facts.archiveBytes)} archive, config ${config.files.length} files → ${mb(config.facts.archiveBytes)}, ${mb(Buffer.byteLength(message))} mail; restore proven`;
      log(`db backup mail: ${archiveLine}`);
      // Judged on each mail built: one keyed notice while the mail stays past the threshold.
      reportKeyedNotices(
        "backup-db-mail-size",
        Buffer.byteLength(message) > DB_BACKUP_NOTICE_BYTES
          ? [{ subject: "db", text: `The database backup mail is ${mb(Buffer.byteLength(message))}, past ${mb(DB_BACKUP_NOTICE_BYTES)}: Gmail refuses large messages, plan another target before it grows much more.` }]
          : []
      );
      if (dryRun) {
        log("db backup mail: dry run — nothing stored");
      } else {
        await session.run("store copy", async (client) => {
          const appended = await client.append(DB_BACKUP_LABEL, message, ["\\Seen"], now);
          if (appended === false) throw new Error(`db backup mail: Gmail refused the APPEND to ${DB_BACKUP_LABEL}`);
          const lock = await client.getMailboxLock(DB_BACKUP_LABEL);
          try {
            // Gmail answers APPENDUID (UIDPLUS): the stored copy is named by it.
            const uid = appended.uid;
            if (uid == null) throw new Error(`db backup mail: Gmail did not name the stored copy's UID (no APPENDUID)`);
            const problem = await storedBackupProblem(client, uid, parts.map((p) => p.facts.archiveSha256));
            if (problem != null) throw new Error(`db backup mail: the stored copy of ${snapshot.name} (uid ${uid}) does not check: ${problem}`);
          } finally {
            lock.release();
          }
        });
        log(`db backup mail: stored ${snapshot.name} in ${DB_BACKUP_LABEL} and read it back`);
      }
    }

    // Retention: the server's rule over the label (moved to Trash), then the label listed again.
    let trashed = 0;
    if (labelExists || !dryRun) {
      trashed = await session.run("prune", async (client) => {
        const lock = await client.getMailboxLock(DB_BACKUP_LABEL);
        try {
          const plan = planBackupPruning(await listStoredBackups(client), today);
          if (plan.trash.length === 0) return 0;
          log(`db backup mail: ${dryRun ? "would move" : "moving"} ${plan.trash.length} old cop${plan.trash.length === 1 ? "y" : "ies"} to Trash: ${plan.trash.map((t) => t.snapshotName).join(", ")}`);
          if (dryRun) return 0;
          const moved = await client.messageMove(plan.trash.map((t) => t.uid), await trashPath(client), { uid: true });
          if (moved === false) throw new Error(`db backup mail: moving old copies to Trash failed`);
          const after = (await listStoredBackups(client)).map((b) => b.uid).sort((a, b) => a - b);
          const expected = plan.keep.map((k) => k.uid).sort((a, b) => a - b);
          if (after.join(",") !== expected.join(",")) {
            throw new Error(`db backup mail: after pruning the label holds uids ${after.join(",")}, expected ${expected.join(",")}`);
          }
          return plan.trash.length;
        } finally {
          lock.release();
        }
      });
    }
    return { sent: !alreadyStored && !dryRun, alreadyStored, trashed };
  });

  if (outcome.alreadyStored) {
    reportStepResult({ nothing_to_do: `${snapshot.name} is already stored and checks` });
  } else {
    reportStepResult({ inserted: outcome.sent ? 1 : 0 });
  }
  log(`db backup mail: done${outcome.trashed > 0 ? `, ${outcome.trashed} old cop${outcome.trashed === 1 ? "y" : "ies"} moved to Trash` : ""}`);
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  console.error(message);
  reportStepResult({ problems: [message.split("\n")[0] ?? message] });
  process.exit(1);
});
