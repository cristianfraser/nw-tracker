import fs from "node:fs";
import { pruneConditionTriage } from "./conditionTriage/prune.js";
import path from "node:path";
import { createDbSnapshot, listDbSnapshots, removeStaleSnapshotTemps, snapshotTempPath } from "./dbSnapshot.js";
import { planSnapshotRetention } from "nw-tracker-contracts/formats/snapshotRetention";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { serverConfig } from "./config.js";
import { ScheduledJob, atStartThen } from "./schedulerKernel.js";
import { hasOpenAppMessage, insertAppMessage, pruneAppMessages, resolveAppMessages } from "./appMessages.js";

/**
 * Daily automatic DB snapshot while the server runs. The SQLite file is the only
 * durable copy of years of reconciled history (imports are incremental; the source
 * Excel is no longer authoritative), so it must not depend on remembering
 * `npm run db:snapshot`.
 *
 * Env (`config.ts`):
 * - `DB_BACKUP_ENABLED`   — off disables (default on; the demo profile defaults it off).
 * - `DB_BACKUP_KEEP`      — days with one snapshot each (default 30); before that one per month
 *                           (`snapshotRetention.ts` in the contracts' formats). Every label is pruned alike — the deploy
 *                           agent's `before-deploy-<sha>` and hand-made `db:snapshot` files too
 *                           (until 2026-11-09 only `auto-daily` was, and 171 deploy snapshots had
 *                           piled up: 4,2 GB in ten days).
 * - `DB_BACKUP_DIR`       — optional second copy (ideally another volume / synced folder). The folder
 *                           must exist: a volume that is not mounted is an error, never recreated on
 *                           the local disk.
 * - `DB_BACKUP_DIR_KEEP`  — the daily window for `DB_BACKUP_DIR` (default 60 days).
 * - `DB_BACKUP_DIR_MONTHLY` — off keeps nothing in `DB_BACKUP_DIR` before that window (default on: one
 *                           per month before it), for a folder meant to hold only the last few days.
 */

const CHECK_INTERVAL_MS = 60 * 60_000;
const AUTO_LABEL = "auto-daily";

let lastBackupChileYmd: string | null = null;

/** Deletes the snapshots in `dir` the retention rule does not keep; returns what went. */
export function pruneDbSnapshots(
  dir: string | undefined,
  dailyDays: number,
  todayYmd = chileCalendarTodayYmd(),
  monthly = true,
): string[] {
  const snapshots = listDbSnapshots(dir);
  const plan = planSnapshotRetention(snapshots.map((s) => path.basename(s.path)), todayYmd, dailyDays, { monthly });
  const byName = new Map(snapshots.map((s) => [path.basename(s.path), s.path]));
  for (const name of plan.prune) {
    const file = byName.get(name)!;
    fs.rmSync(file);
    // A snapshot opened by a tool may have left its journal files beside it.
    for (const sibling of [`${file}-wal`, `${file}-shm`]) if (fs.existsSync(sibling)) fs.rmSync(sibling);
  }
  return plan.prune;
}

/**
 * Copies a snapshot into the second folder (temp name, then rename, like the snapshot itself) and
 * prunes that folder. The folder must exist (`DB_BACKUP_DIR` names another volume or a synced
 * folder; creating it would put the "second" copy on the local disk when the volume is missing).
 */
export function copySnapshotToDir(
  snapshotPath: string,
  dir: string,
  dirKeep: number,
  todayYmd = chileCalendarTodayYmd(),
  dirMonthly = true,
): string {
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    throw new Error(`DB_BACKUP_DIR ${dir} does not exist (is the volume mounted?)`);
  }
  for (const name of removeStaleSnapshotTemps(dir)) console.log(`db-backup: removed stale temp file ${name} from the secondary folder`);
  const name = path.basename(snapshotPath);
  const dest = path.join(dir, name);
  const temp = snapshotTempPath(dir, name);
  try {
    fs.copyFileSync(snapshotPath, temp);
    fs.renameSync(temp, dest);
  } catch (e) {
    fs.rmSync(temp, { force: true });
    throw e;
  }
  console.log(`db-backup: secondary copy ${dest}`);
  for (const pruned of pruneDbSnapshots(dir, dirKeep, todayYmd, dirMonthly)) console.log(`db-backup: pruned secondary ${pruned}`);
  return dest;
}

export const DB_BACKUP_FAILED_TITLE = "Database backup failed";
export const DB_BACKUP_SECONDARY_FAILED_TITLE = "Database backup: second copy failed";
/** The condition «Database backup failed» reports; the next snapshot (and its pruning) resolves it. */
export const DB_BACKUP_CONDITION_KEY = "db-backup";
/** The condition the second copy's failure reports; the next second copy resolves it. */
export const DB_BACKUP_SECONDARY_CONDITION_KEY = "db-backup-secondary";

/**
 * Every failure goes to the log; the notification is raised only while none of its condition is
 * open, so an outage is one notification, resolved by the next success.
 */
function reportBackupFailure(title: string, conditionKey: string, detail: string): void {
  console.error(`db-backup: ${title.toLowerCase()} — ${detail}`);
  if (hasOpenAppMessage(conditionKey)) return;
  insertAppMessage(
    "notification",
    title,
    `${detail}\nThe check runs again every hour; this notification stays open until it succeeds.`,
    { conditionKey, jobId: null }
  );
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Tests: forget the day's backup and the day's message prune. */
export function resetDbBackupStateForTest(): void {
  lastBackupChileYmd = null;
  lastMessagePruneChileYmd = null;
}

/** Latest existing auto snapshot's Chile day (survives server restarts within a day). */
function lastAutoSnapshotYmd(): string | null {
  const auto = listDbSnapshots().find((s) =>
    path.basename(s.path).endsWith(`-${AUTO_LABEL}.db`)
  );
  if (!auto) return null;
  const m = /^(\d{4})(\d{2})(\d{2})-/.exec(path.basename(auto.path));
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
}

/**
 * Today's snapshot, once per Chile day. The primary folder is pruned whatever happens to the second
 * copy, and each failure (the snapshot, the second copy) is reported on its own.
 */
export async function backupTick(opts?: { destDir?: string }): Promise<void> {
  const today = chileCalendarTodayYmd();
  if (lastBackupChileYmd === today) return;
  let snapshotPath: string;
  try {
    const r = await createDbSnapshot({ label: AUTO_LABEL, destDir: opts?.destDir });
    lastBackupChileYmd = today;
    snapshotPath = r.path;
    console.log(`db-backup: ${path.basename(r.path)} (${(r.bytes / 1024 / 1024).toFixed(1)} MiB)`);
  } catch (e) {
    reportBackupFailure(DB_BACKUP_FAILED_TITLE, DB_BACKUP_CONDITION_KEY, errorText(e));
    return;
  }
  const { dir, dirKeep, dirMonthly, keep } = serverConfig().dbBackup;
  if (dir) {
    try {
      copySnapshotToDir(snapshotPath, dir, dirKeep, today, dirMonthly);
      resolveAppMessages(DB_BACKUP_SECONDARY_CONDITION_KEY);
    } catch (e) {
      reportBackupFailure(DB_BACKUP_SECONDARY_FAILED_TITLE, DB_BACKUP_SECONDARY_CONDITION_KEY, errorText(e));
    }
  }
  try {
    for (const name of pruneDbSnapshots(opts?.destDir, keep, today)) console.log(`db-backup: pruned ${name}`);
    resolveAppMessages(DB_BACKUP_CONDITION_KEY);
  } catch (e) {
    reportBackupFailure(DB_BACKUP_FAILED_TITLE, DB_BACKUP_CONDITION_KEY, `pruning old snapshots: ${errorText(e)}`);
  }
}

let lastMessagePruneChileYmd: string | null = null;

/**
 * Old app messages are pruned once per Chile day, right after that day's snapshot exists, so every
 * deleted row is still in the snapshots (`pruneAppMessages` holds the retention). A day whose
 * snapshot failed prunes nothing; the hourly check tries both again.
 */
export function pruneAppMessagesAfterDailySnapshot(now: Date = new Date()): void {
  const today = chileCalendarTodayYmd();
  if (lastBackupChileYmd !== today || lastMessagePruneChileYmd === today) return;
  const pruned = pruneAppMessages(now);
  const triage = pruneConditionTriage();
  lastMessagePruneChileYmd = today;
  if (triage.lists + triage.answers + triage.attempts + triage.shadow > 0) {
    console.log(
      `db-backup: pruned ${triage.lists} broker list(s), ${triage.answers} triage answer(s), ${triage.attempts} triage attempt(s) and ${triage.shadow} shadow job folder(s)`
    );
  }
  if (pruned.logs + pruned.notifications > 0) {
    console.log(`db-backup: pruned ${pruned.logs} log message(s) and ${pruned.notifications} read notification(s)`);
  }
}

/** Checked at start and every hour after the last check (the kernel's in-flight guard keeps one at a time). */
let lastCheckAtMs = 0;
const backupJob = new ScheduledJob({
  name: "db-backup",
  // A failed snapshot or copy is `db-backup` / `db-backup-secondary`; a throw is `scheduler-run:db-backup`.
  failureCondition: "own",
  enabled: () => serverConfig().dbBackup.enabled,
  next: atStartThen(() => lastCheckAtMs + CHECK_INTERVAL_MS),
  run: async () => {
    lastCheckAtMs = Date.now();
    await backupTick();
    pruneAppMessagesAfterDailySnapshot();
    return "ok";
  },
});

export function startDbBackupScheduler(): void {
  if (backupJob.isEnabled) return;
  if (!serverConfig().dbBackup.enabled) {
    console.log("db-backup: disabled (DB_BACKUP_ENABLED=0)");
    return;
  }
  lastBackupChileYmd = lastAutoSnapshotYmd();
  backupJob.start();
}

