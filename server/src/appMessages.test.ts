import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  APP_MESSAGE_LOG_RETENTION_DAYS,
  APP_MESSAGE_READ_NOTIFICATION_RETENTION_DAYS,
  appMessagesAttention,
  hasOpenAppMessage,
  insertAppMessage,
  listAppMessages,
  openAppMessageKeys,
  pruneAppMessages,
  resolveAppMessages,
  unreadNotificationCount,
} from "./appMessages.js";
import { db } from "./db.js";
import { backupTick, pruneAppMessagesAfterDailySnapshot, resetDbBackupStateForTest } from "./dbBackupScheduler.js";

// Fixtures dated in 1990 under their own titles, pruned with a `now` in 1990: every row of the fork's
// database is newer than any cutoff, so only these can go.
const PREFIX = "vitest-prune ";
const NOW = new Date("1990-09-01T12:00:00Z");
const DAY = 24 * 60 * 60_000;

function stamp(msBeforeNow: number): string {
  return new Date(NOW.getTime() - msBeforeNow).toISOString().slice(0, 19).replace("T", " ");
}

function insert(kind: "log" | "notification", title: string, msBeforeNow: number, read = false, resolved = false): number {
  const created = stamp(msBeforeNow);
  return Number(
    db
      .prepare(`INSERT INTO app_messages (kind, title, body, created_at, read_at, resolved_at) VALUES (?, ?, 'x', ?, ?, ?)`)
      .run(kind, PREFIX + title, created, read ? created : null, resolved ? created : null).lastInsertRowid
  );
}

function surviving(): Set<number> {
  const rows = db.prepare(`SELECT id FROM app_messages WHERE title LIKE ?`).all(`${PREFIX}%`) as { id: number }[];
  return new Set(rows.map((r) => r.id));
}

function cleanUp(): void {
  db.prepare(`DELETE FROM app_messages WHERE title LIKE ?`).run(`${PREFIX}%`);
}

describe("pruneAppMessages", () => {
  beforeEach(cleanUp);
  afterEach(cleanUp);

  it("deletes logs past 30 days and read notifications past 180 days, at the boundaries", () => {
    const logAtLimit = insert("log", "a", APP_MESSAGE_LOG_RETENTION_DAYS * DAY);
    const logPastLimit = insert("log", "a", APP_MESSAGE_LOG_RETENTION_DAYS * DAY + 1000);
    const logNewest = insert("log", "a", DAY);
    const readAtLimit = insert("notification", "n", APP_MESSAGE_READ_NOTIFICATION_RETENTION_DAYS * DAY, true);
    const readPastLimit = insert("notification", "n", APP_MESSAGE_READ_NOTIFICATION_RETENTION_DAYS * DAY + 1000, true);
    const unreadAncient = insert("notification", "n", 400 * DAY);
    const notificationNewest = insert("notification", "n", DAY, true);
    // A notification 60 days old, read: past the log retention, inside the notification one.
    const readRecent = insert("notification", "n", 60 * DAY, true);

    expect(pruneAppMessages(NOW)).toEqual({ logs: 1, notifications: 1 });
    expect(surviving()).toEqual(
      new Set([logAtLimit, logNewest, readAtLimit, unreadAncient, notificationNewest, readRecent])
    );
    expect(surviving().has(logPastLimit)).toBe(false);
    expect(surviving().has(readPastLimit)).toBe(false);
  });

  it("deletes an old resolved notification even unread; an unread open one stays", () => {
    const resolvedUnread = insert("notification", "r", APP_MESSAGE_READ_NOTIFICATION_RETENTION_DAYS * DAY + 1000, false, true);
    const openUnread = insert("notification", "r", APP_MESSAGE_READ_NOTIFICATION_RETENTION_DAYS * DAY + 1000);
    const newest = insert("notification", "r", DAY);
    expect(pruneAppMessages(NOW)).toEqual({ logs: 0, notifications: 1 });
    expect(surviving()).toEqual(new Set([openUnread, newest]));
    expect(surviving().has(resolvedUnread)).toBe(false);
  });
});

describe("pruneAppMessagesAfterDailySnapshot", () => {
  const roots: string[] = [];
  const savedDir = process.env.DB_BACKUP_DIR;
  beforeEach(() => {
    cleanUp();
    resetDbBackupStateForTest();
  });
  afterEach(() => {
    cleanUp();
    resetDbBackupStateForTest();
    if (savedDir === undefined) delete process.env.DB_BACKUP_DIR;
    else process.env.DB_BACKUP_DIR = savedDir;
  });
  afterAll(() => {
    for (const r of roots) fs.rmSync(r, { recursive: true, force: true });
  });

  it("prunes only once today's snapshot exists, and once per Chile day", async () => {
    insert("log", "gate", 100 * DAY);
    insert("log", "gate", 10 * DAY);
    pruneAppMessagesAfterDailySnapshot(NOW);
    expect(surviving().size).toBe(2);

    delete process.env.DB_BACKUP_DIR;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nw-vitest-prune-"));
    roots.push(dir);
    await backupTick({ destDir: dir });
    pruneAppMessagesAfterDailySnapshot(NOW);
    expect(surviving().size).toBe(1);

    insert("log", "gate", 120 * DAY);
    pruneAppMessagesAfterDailySnapshot(NOW);
    expect(surviving().size).toBe(2);
  });
});

describe("conditions", () => {
  const KEY = "vitest-condition:a";
  const OTHER = "vitest-condition:b";
  const cleanConditions = () => db.prepare(`DELETE FROM app_messages WHERE condition_key LIKE 'vitest-condition:%'`).run();
  beforeEach(cleanConditions);
  afterEach(cleanConditions);

  it("keeps a keyed notification open until its key is resolved, and the unread count drops with it", () => {
    const before = unreadNotificationCount();
    const id = insertAppMessage("notification", `${PREFIX}cond`, "failing", { conditionKey: KEY });
    insertAppMessage("notification", `${PREFIX}cond`, "other", { conditionKey: OTHER });
    expect(unreadNotificationCount()).toBe(before + 2);
    expect(hasOpenAppMessage(KEY)).toBe(true);
    expect(openAppMessageKeys("vitest-condition:").sort()).toEqual([KEY, OTHER]);

    expect(resolveAppMessages(KEY)).toBe(1);
    expect(resolveAppMessages(KEY)).toBe(0);
    expect(hasOpenAppMessage(KEY)).toBe(false);
    expect(openAppMessageKeys("vitest-condition:")).toEqual([OTHER]);
    // Resolved, still unread: it no longer badges.
    expect(unreadNotificationCount()).toBe(before + 1);
    const row = db.prepare(`SELECT read_at, resolved_at FROM app_messages WHERE id = ?`).get(id) as {
      read_at: string | null;
      resolved_at: string | null;
    };
    expect(row.read_at).toBeNull();
    expect(row.resolved_at).not.toBeNull();
  });

  it("writes and resolves nothing on a dry run", () => {
    expect(insertAppMessage("notification", `${PREFIX}cond`, "x", { dryRun: true, conditionKey: KEY })).toBeNull();
    expect(hasOpenAppMessage(KEY)).toBe(false);
    insertAppMessage("notification", `${PREFIX}cond`, "x", { conditionKey: KEY });
    expect(resolveAppMessages(KEY, true)).toBe(0);
    expect(hasOpenAppMessage(KEY)).toBe(true);
  });
});

describe("attention", () => {
  const KEY = "vitest-attention:a";
  const clean = () => db.prepare(`DELETE FROM app_messages WHERE title LIKE 'vitest-attention %'`).run();
  beforeEach(clean);
  afterEach(clean);
  const ours = (rows: { id: number }[], ids: number[]) => rows.map((r) => r.id).filter((id) => ids.includes(id));

  it("lists open conditions read or not, and unread findings until they are read", () => {
    const open = insertAppMessage("notification", "vitest-attention open", "x", { conditionKey: KEY })!;
    const resolved = insertAppMessage("notification", "vitest-attention resolved", "x", { conditionKey: `${KEY}-done` })!;
    resolveAppMessages(`${KEY}-done`);
    const finding = insertAppMessage("notification", "vitest-attention finding", "x")!;
    const log = insertAppMessage("log", "vitest-attention log", "x")!;
    const ids = [open, resolved, finding, log];

    const before = appMessagesAttention();
    expect(ours(before.open, ids)).toEqual([open]);
    expect(ours(before.unread, ids)).toEqual([finding]);

    // As «mark all read» stamps them (only this file's rows: the fork's other notifications stay as they are).
    db.prepare(`UPDATE app_messages SET read_at = datetime('now') WHERE id IN (?, ?)`).run(open, finding);
    const after = appMessagesAttention();
    // Read, the open condition stays until it ends; the read finding leaves.
    expect(ours(after.open, ids)).toEqual([open]);
    expect(ours(after.unread, ids)).toEqual([]);

    resolveAppMessages(KEY);
    expect(ours(appMessagesAttention().open, ids)).toEqual([]);
  });

  it("lists both kinds of unattached messages and leaves out a job's", () => {
    const jobId = Number(
      db
        .prepare(
          `INSERT INTO jobs (kind, status, reason, enqueued_by, resources_json, lease_ms, created_at)
           VALUES ('vitest.attention', 'done', 'vitest', 'vitest', '[]', 60000, datetime('now'))`
        )
        .run().lastInsertRowid
    );
    try {
      const note = insertAppMessage("notification", "vitest-attention note", "x")!;
      const log = insertAppMessage("log", "vitest-attention log", "x")!;
      const attached = insertAppMessage("log", "vitest-attention attached", "x", { jobId })!;
      const ids = [note, log, attached];
      expect(ours(listAppMessages("any", 10_000, "none"), ids).sort()).toEqual([note, log].sort());
      expect(ours(listAppMessages("any", 10_000, "any"), ids).sort()).toEqual(ids.sort());
      expect(ours(listAppMessages("log", 10_000, "none"), ids)).toEqual([log]);
    } finally {
      clean();
      db.prepare(`DELETE FROM jobs WHERE id = ?`).run(jobId);
    }
  });
});
