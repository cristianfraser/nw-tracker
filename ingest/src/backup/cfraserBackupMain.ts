/**
 * Keep an encrypted copy of `cfraser/` in Google Drive (docs/verification-layers-plan.md, wave 7
 * item 1 (b)): the documents, stored readings and state that the database mail does not carry.
 *
 *   npm run backup:cfraser -w nw-tracker-ingest       # nightly (daily poll, unit «cfraser backup»)
 *   … -- --dry-run                                    # pack, seal and prove the restore, list Drive; upload and trash nothing
 *   … -- --full                                       # a full copy tonight, whatever is due
 *
 * The kept files (`cfraserBackupFiles`: everything but browser profiles, traces, captures,
 * diagnostics, the mail cache and logs) are hashed. A **full** copy is due when Drive holds no
 * checked full or the newest is 7 days old; otherwise a **change set** against the newest full
 * (its manifest downloaded and opened) holds what is new or changed since and lists what was
 * deleted; one that would repeat the newest change set sends nothing. The tar is sealed like the
 * database (`sealFile`: xz, then openssl with the Keychain passphrase `nw-tracker-db-backup`),
 * proven to restore, uploaded into the app's folder `nw-tracker-cfraser-backups` with its sealed
 * manifest, downloaded again and hashed, and only then marked checked. Then the folder is pruned:
 * fulls by the server's snapshot rule, change sets but the newest on the newest full, anything
 * never checked (`planCfraserPruning`), to the Drive trash; and listed again to see it holds what
 * was kept. Restore: unpack the newest full, then its newest change set, delete what its manifest
 * lists as deleted.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { log } from "../log.js";
import { resolveRepoRoot } from "../paths.js";
import { readKeychainSecret } from "../keychain.js";
import { reportKeyedNotices, reportStepResult } from "../stepResult.js";
import {
  CFRASER_BACKUP_FOLDER,
  CFRASER_FULL_NOTICE_BYTES,
  cfraserArchiveName,
  cfraserBackupFiles,
  cfraserManifestSchema,
  changeSetDigest,
  changesSince,
  hashFiles,
  manifestNameOf,
  parseCfraserArchiveName,
  planCfraserPruning,
  planCfraserRun,
  type CfraserManifest,
  type StoredCopy,
} from "./cfraserBackup.js";
import { openSealed, runTool, sealFile } from "./dbBackupArchive.js";
import { archiveFileName, DB_BACKUP_KEYCHAIN_ACCOUNT, DB_BACKUP_KEYCHAIN_SERVICE } from "./dbMailBackup.js";
import { DriveClient, loadDriveCredentials, type DriveFile } from "./googleDrive.js";
import { parseJsonWith } from "nw-tracker-contracts/formats/json";

function mb(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** Chile wall clock as `YYYYMMDD-HHMMSS` and its day. */
function chileStamp(now: Date): { stamp: string; ymd: string } {
  const s = new Intl.DateTimeFormat("sv-SE", { timeZone: "America/Santiago", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).format(now);
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(s);
  if (!m) throw new Error(`cfraser backup: unexpected clock text ${s}`);
  return { stamp: `${m[1]}${m[2]}${m[3]}-${m[4]}${m[5]}${m[6]}`, ymd: `${m[1]}-${m[2]}-${m[3]}` };
}

/** The copies in the folder: each archive with its manifest's id, read from the names and app properties. */
function storedCopies(files: readonly DriveFile[]): { copies: StoredCopy[]; strays: DriveFile[] } {
  const byName = new Map(files.map((f) => [f.name, f]));
  const copies: StoredCopy[] = [];
  const claimed = new Set<string>();
  for (const f of files) {
    const plain = f.name.endsWith(".xz.enc") ? f.name.slice(0, -".xz.enc".length) : null;
    if (plain == null || parseCfraserArchiveName(plain) == null) continue;
    const manifest = byName.get(archiveFileName(manifestNameOf(plain)));
    claimed.add(f.id);
    if (manifest) claimed.add(manifest.id);
    const props = f.appProperties ?? {};
    copies.push({
      id: f.id,
      plainName: plain,
      verified: props.verified === "1" && manifest?.appProperties?.verified === "1",
      manifestId: manifest?.id ?? null,
      manifestIterations: manifest?.appProperties?.iterations != null ? Number(manifest.appProperties.iterations) : null,
      digest: props.digest ?? null,
      base: props.base ?? null,
    });
  }
  return { copies, strays: files.filter((f) => !claimed.has(f.id)) };
}

async function main(): Promise<void> {
  const dryRun = process.argv.includes("--dry-run");
  const forceFull = process.argv.includes("--full");
  const repoRoot = resolveRepoRoot();
  const passphrase = readKeychainSecret(DB_BACKUP_KEYCHAIN_SERVICE, DB_BACKUP_KEYCHAIN_ACCOUNT);
  const drive = await DriveClient.open(loadDriveCredentials());
  const now = new Date();
  const { stamp, ymd } = chileStamp(now);

  const folderId = await drive.folder(CFRASER_BACKUP_FOLDER, { create: !dryRun });
  const listed = folderId == null ? { copies: [], strays: [] } : storedCopies(await drive.filesIn(folderId));

  const current = await hashFiles(repoRoot, cfraserBackupFiles(repoRoot));
  log(`cfraser backup: ${current.length} files, ${mb(current.reduce((n, f) => n + f.bytes, 0))}`);

  const planned = forceFull ? { kind: "full" as const } : planCfraserRun(listed.copies, stamp);
  let toSend: { manifest: CfraserManifest; digest: string | null } | null;
  if (planned.kind === "full") {
    toSend = { manifest: { schema: 1, kind: "full", name: cfraserArchiveName(stamp, "full"), base: null, files: current, deleted: [] }, digest: null };
  } else {
    const baseManifestId = planned.base.manifestId;
    if (baseManifestId == null) throw new Error(`cfraser backup: ${planned.base.plainName} has no manifest`);
    const base = parseJsonWith(cfraserManifestSchema, (await openSealed(await drive.download(baseManifestId), passphrase, iterationsOf(planned.base))).toString("utf8"), `cfraser backup manifest of ${planned.base.plainName}`);
    if (base.name !== planned.base.plainName) throw new Error(`cfraser backup: the manifest of ${planned.base.plainName} names ${base.name}`);
    const { files, deleted } = changesSince(base, current);
    const digest = changeSetDigest(files, deleted);
    const newestChange = listed.copies
      .filter((c) => c.verified && c.base === base.name && parseCfraserArchiveName(c.plainName)?.kind === "changes")
      .sort((a, b) => (a.plainName < b.plainName ? 1 : -1))[0];
    const repeats = newestChange ? newestChange.digest === digest : files.length === 0 && deleted.length === 0;
    log(`cfraser backup: since ${base.name}: ${files.length} new or changed (${mb(files.reduce((n, f) => n + f.bytes, 0))}), ${deleted.length} deleted`);
    toSend = repeats ? null : { manifest: { schema: 1, kind: "changes", name: cfraserArchiveName(stamp, "changes"), base: base.name, files, deleted }, digest };
  }

  let inserted = 0;
  /** Drive ids uploaded and read back tonight: never trashed, whatever a lagging listing says. */
  const sentIds = new Set<string>();
  if (toSend) {
    const { manifest, digest } = toSend;
    const work = fs.mkdtempSync(path.join(os.tmpdir(), "nw-cfraser-backup-"));
    try {
      const tarFile = path.join(work, manifest.name);
      const listFile = path.join(work, "files.txt");
      fs.writeFileSync(listFile, manifest.files.map((f) => `${f.path}\n`).join(""));
      // An empty change set (only deletions) is an empty tar: -T of an empty list.
      await runTool("tar", ["--no-mac-metadata", "-cf", tarFile, "-C", repoRoot, "-T", listFile]);
      const archive = await sealFile(tarFile, passphrase);
      const manifestFile = path.join(work, manifestNameOf(manifest.name));
      fs.writeFileSync(manifestFile, `${JSON.stringify(manifest)}\n`);
      const sealedManifest = await sealFile(manifestFile, passphrase);
      log(`cfraser backup: ${manifest.name}: ${manifest.files.length} files, ${mb(archive.facts.plainBytes)} → ${mb(archive.facts.archiveBytes)} sealed; restore proven`);
      // Judged only on a full copy (a change set says nothing of its size): one keyed notice while the full copies stay past the threshold.
      if (manifest.kind === "full") {
        reportKeyedNotices(
          "backup-cfraser-size",
          archive.facts.archiveBytes > CFRASER_FULL_NOTICE_BYTES
            ? [{ subject: "full", text: `The cfraser full copy is ${mb(archive.facts.archiveBytes)}, past ${mb(CFRASER_FULL_NOTICE_BYTES)}: the Google account's 15 GB also holds the database mails.` }]
            : []
        );
      }
      if (dryRun || folderId == null) {
        log("cfraser backup: dry run — nothing uploaded");
      } else {
        const props: Record<string, string> = { kind: manifest.kind, iterations: String(archive.facts.pbkdf2Iterations), ...(manifest.base ? { base: manifest.base } : {}), ...(digest ? { digest } : {}) };
        const storedArchive = await drive.upload(folderId, archiveFileName(manifest.name), archive.archive, props);
        const storedManifest = await drive.upload(folderId, archiveFileName(manifestNameOf(manifest.name)), sealedManifest.archive, { iterations: String(sealedManifest.facts.pbkdf2Iterations) });
        for (const [stored, facts] of [
          [storedArchive, archive.facts],
          [storedManifest, sealedManifest.facts],
        ] as const) {
          const back = await drive.sha256Of(stored.id);
          if (back.sha256 !== facts.archiveSha256 || back.bytes !== facts.archiveBytes) {
            throw new Error(`cfraser backup: ${stored.name} reads back as ${back.bytes} bytes sha256 ${back.sha256}, sent ${facts.archiveBytes} bytes ${facts.archiveSha256}`);
          }
        }
        await drive.setAppProperties(storedManifest.id, { verified: "1" });
        await drive.setAppProperties(storedArchive.id, { verified: "1" });
        sentIds.add(storedArchive.id);
        sentIds.add(storedManifest.id);
        inserted = 1;
        log(`cfraser backup: uploaded ${manifest.name} and its manifest, read both back`);
      }
    } finally {
      fs.rmSync(work, { recursive: true, force: true });
    }
  } else {
    log("cfraser backup: nothing changed since the newest change set — nothing sent");
  }

  // Retention, then the folder listed again and held to the plan.
  if (folderId != null) {
    const listedNow = storedCopies(await drive.filesIn(folderId));
    const before = {
      copies: listedNow.copies.map((c) => (sentIds.has(c.id) ? { ...c, verified: true } : c)),
      strays: listedNow.strays.filter((f) => !sentIds.has(f.id)),
    };
    const plan = planCfraserPruning(before.copies, ymd);
    if (plan.trash.some((c) => sentIds.has(c.id))) throw new Error("cfraser backup: the pruning plan would trash tonight's copy");
    for (const c of plan.trash) log(`cfraser backup: ${dryRun ? "would trash" : "trash"} ${c.plainName}${c.verified ? "" : " (never checked)"}`);
    for (const s of before.strays) log(`cfraser backup: ${dryRun ? "would trash" : "trash"} stray ${s.name}`);
    if (!dryRun) {
      for (const c of plan.trash) {
        await drive.trash(c.id);
        if (c.manifestId) await drive.trash(c.manifestId);
      }
      for (const s of before.strays) await drive.trash(s.id);
      const after = storedCopies(await drive.filesIn(folderId));
      const want = plan.keep.map((c) => c.plainName).sort().join(",");
      const have = after.copies.map((c) => c.plainName).sort().join(",");
      if (want !== have || after.strays.length > 0) throw new Error(`cfraser backup: after pruning the folder holds ${have || "nothing"} (+${after.strays.length} strays), the plan kept ${want || "nothing"}`);
      log(`cfraser backup: folder holds ${plan.keep.length} copies (${plan.keep.map((c) => c.plainName).join(", ")})`);
    }
  }

  reportStepResult(toSend == null ? { nothing_to_do: "nothing changed since the newest copy" } : { inserted });
}

/** The PBKDF2 iterations a copy's manifest was sealed with, as its upload recorded them. */
function iterationsOf(copy: StoredCopy): number {
  const n = copy.manifestIterations;
  if (n == null || !Number.isInteger(n) || n < 1) throw new Error(`cfraser backup: the manifest of ${copy.plainName} records no PBKDF2 iterations`);
  return n;
}

main().catch((e: unknown) => {
  const message = e instanceof Error ? e.message : String(e);
  console.error(message);
  reportStepResult({ problems: [message] });
  process.exit(1);
});
