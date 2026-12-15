/**
 * The off-machine copy of `cfraser/` (docs/verification-layers-plan.md, wave 7 item 1 (b)): which
 * files go, the manifest that says what a copy holds, and the rules that decide what a run uploads
 * and what it trashes. Pure; the Drive calls are `cfraserBackupMain.ts`.
 *
 * A **full** copy holds every kept file; a **change set** holds the files new or changed since the
 * full it names (by sha256, never mtime: a rename keeps its mtime) and lists the files deleted since.
 * Restore = unpack the newest full, then its newest change set, then delete what that set lists.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { planSnapshotRetention } from "nw-tracker-contracts/formats/snapshotRetention";
import { z } from "zod";

/** The Drive folder the copies live in; the app creates it (scope `drive.file` sees only its own files). */
export const CFRASER_BACKUP_FOLDER = "nw-tracker-cfraser-backups";
/** A full copy is due when the newest verified full is this old (days). */
export const CFRASER_FULL_EVERY_DAYS = 7;
/** Fulls are kept one a day for this many days, then one a month (the server's snapshot rule). */
const CFRASER_DAILY_DAYS = 30;
/** A full copy past this size is a step notice (the account's 15 GB holds the mail copies too). */
export const CFRASER_FULL_NOTICE_BYTES = 400 * 1024 * 1024;

/**
 * Top-level folders of `cfraser/` that stay home: browser profiles (sessions, rebuilt by a sign-in),
 * run traces, API captures, scraper diagnostics and the mail cache (a copy of Gmail).
 */
export function cfraserTopDirStaysHome(name: string): boolean {
  return name.includes("profile") || name.endsWith("-traces") || name.endsWith("-captures") || name === "scraper-diagnostics" || name === "mail-cache";
}

/** Log files (`*.log`, rotated `*.log.1`) stay home wherever they are. */
function isLogFile(name: string): boolean {
  return /\.log(\.\d+)?$/.test(name);
}

/**
 * Every kept file of `cfraser/`, paths relative to the repo (`cfraser/…`), sorted. Hidden files are
 * kept (fetch ledgers, cursors, latches: a restore needs them); symbolic links are not followed.
 * A path holding a line break throws: the tar's file list is one path per line.
 */
export function cfraserBackupFiles(repoRoot: string): string[] {
  const out: string[] = [];
  const walk = (rel: string, top: boolean): void => {
    for (const e of fs.readdirSync(path.join(repoRoot, rel), { withFileTypes: true })) {
      const child = `${rel}/${e.name}`;
      if (/[\r\n]/.test(e.name)) throw new Error(`cfraser backup: a file name with a line break: ${JSON.stringify(child)}`);
      if (e.isDirectory()) {
        if (!(top && cfraserTopDirStaysHome(e.name))) walk(child, false);
      } else if (e.isFile() && !isLogFile(e.name)) {
        out.push(child);
      }
    }
  };
  walk("cfraser", true);
  return out.sort();
}

export type BackupKind = "full" | "changes";

const STAMP_RE = /^(\d{8}-\d{6})-cfraser-(full|changes)\.tar$/;

/** The plain tar's name: the stamp first, so the server's retention rule reads it. */
export function cfraserArchiveName(stamp: string, kind: BackupKind): string {
  if (!/^\d{8}-\d{6}$/.test(stamp)) throw new Error(`cfraser backup: "${stamp}" is not a YYYYMMDD-HHMMSS stamp`);
  return `${stamp}-cfraser-${kind}.tar`;
}

/** The stamp and kind a copy's plain name states, or null for any other name. */
export function parseCfraserArchiveName(name: string): { stamp: string; kind: BackupKind } | null {
  const m = STAMP_RE.exec(name);
  if (!m?.[1] || !m[2]) return null;
  return { stamp: m[1], kind: m[2] === "full" ? "full" : "changes" };
}

/** The sealed manifest beside a copy: `<plain name>.manifest.json`, sealed like the copy. */
export function manifestNameOf(plainName: string): string {
  return `${plainName}.manifest.json`;
}

const manifestFileSchema = z.object({ path: z.string().min(1), sha256: z.string().regex(/^[0-9a-f]{64}$/), bytes: z.number().int().nonnegative() });
export const cfraserManifestSchema = z.object({
  schema: z.literal(1),
  kind: z.enum(["full", "changes"]),
  /** The copy's plain name. */
  name: z.string(),
  /** A change set's full (its plain name); null for a full. */
  base: z.string().nullable(),
  /** Every file the copy's tar holds. */
  files: z.array(manifestFileSchema),
  /** A change set's files deleted since its full; empty for a full. */
  deleted: z.array(z.string()),
});
export type CfraserManifest = z.infer<typeof cfraserManifestSchema>;
export type ManifestFile = CfraserManifest["files"][number];

/** sha256 and size of each file (paths relative to the repo), streamed. */
export async function hashFiles(repoRoot: string, rels: readonly string[]): Promise<ManifestFile[]> {
  const out: ManifestFile[] = [];
  for (const rel of rels) {
    const hash = createHash("sha256");
    let bytes = 0;
    for await (const chunk of fs.createReadStream(path.join(repoRoot, rel))) {
      const buf = chunk instanceof Buffer ? chunk : Buffer.from(String(chunk));
      hash.update(buf);
      bytes += buf.length;
    }
    out.push({ path: rel, sha256: hash.digest("hex"), bytes });
  }
  return out;
}

/** A change set against a full: files new or with another hash, and files the full had that are gone. */
export function changesSince(base: CfraserManifest, current: readonly ManifestFile[]): { files: ManifestFile[]; deleted: string[] } {
  if (base.kind !== "full") throw new Error(`cfraser backup: a change set's base must be a full copy, ${base.name} is ${base.kind}`);
  const before = new Map(base.files.map((f) => [f.path, f.sha256]));
  const now = new Set(current.map((f) => f.path));
  return {
    files: current.filter((f) => before.get(f.path) !== f.sha256),
    deleted: base.files.map((f) => f.path).filter((p) => !now.has(p)),
  };
}

/** One digest of what a change set holds, to tell whether a new one would repeat the newest. */
export function changeSetDigest(files: readonly ManifestFile[], deleted: readonly string[]): string {
  const lines = [...files.map((f) => `+${f.path}\t${f.sha256}`), ...deleted.map((p) => `-${p}`)].sort();
  return createHash("sha256").update(lines.join("\n")).digest("hex");
}

/** A copy in the Drive folder, as listed: its Drive id, plain name and whether its read-back checked. */
export type StoredCopy = {
  id: string;
  plainName: string;
  verified: boolean;
  manifestId: string | null;
  /** The PBKDF2 iterations the manifest was sealed with (its app property). */
  manifestIterations: number | null;
  digest: string | null;
  base: string | null;
};

/** Stamp (`YYYYMMDD-HHMMSS`) → epoch ms, the stamp read as UTC (day arithmetic only). */
function stampMs(stamp: string): number {
  const m = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})$/.exec(stamp);
  if (!m) throw new Error(`cfraser backup: bad stamp ${stamp}`);
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]));
}

/** What tonight's run uploads: a full when none checked or the newest is a week old, else a change set on the newest full. */
export function planCfraserRun(stored: readonly StoredCopy[], nowStamp: string): { kind: "full" } | { kind: "changes"; base: StoredCopy } {
  const fulls = stored.filter((c) => c.verified && parseCfraserArchiveName(c.plainName)?.kind === "full").sort((a, b) => (a.plainName < b.plainName ? 1 : -1));
  const newest = fulls[0];
  if (!newest) return { kind: "full" };
  const parsed = parseCfraserArchiveName(newest.plainName);
  if (!parsed) throw new Error(`cfraser backup: ${newest.plainName} is not a copy name`);
  const ageDays = (stampMs(nowStamp) - stampMs(parsed.stamp)) / 86_400_000;
  return ageDays >= CFRASER_FULL_EVERY_DAYS ? { kind: "full" } : { kind: "changes", base: newest };
}

/**
 * What stays and what goes to the trash once tonight's copy is in and checked: fulls by the
 * server's retention rule (one a day for 30 days, then one a month); of the change sets only the
 * newest one on the newest full; every copy whose read-back never checked (an interrupted run).
 */
export function planCfraserPruning(stored: readonly StoredCopy[], todayYmd: string): { keep: StoredCopy[]; trash: StoredCopy[] } {
  const verified = stored.filter((c) => c.verified && parseCfraserArchiveName(c.plainName) != null);
  const fulls = verified.filter((c) => parseCfraserArchiveName(c.plainName)?.kind === "full");
  const { keep: keptNames } = planSnapshotRetention(
    fulls.map((c) => c.plainName),
    todayYmd,
    CFRASER_DAILY_DAYS
  );
  const keptFulls = new Set(keptNames);
  const newestFull = [...fulls].map((c) => c.plainName).sort().at(-1) ?? null;
  const newestChange = verified
    .filter((c) => parseCfraserArchiveName(c.plainName)?.kind === "changes" && newestFull != null && c.base === newestFull)
    .map((c) => c.plainName)
    .sort()
    .at(-1);
  const keep: StoredCopy[] = [];
  const trash: StoredCopy[] = [];
  for (const c of stored) {
    const kind = c.verified ? parseCfraserArchiveName(c.plainName)?.kind : undefined;
    const kept = kind === "full" ? keptFulls.has(c.plainName) : kind === "changes" ? c.plainName === newestChange : false;
    (kept ? keep : trash).push(c);
  }
  return { keep, trash };
}
