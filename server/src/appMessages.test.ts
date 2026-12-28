import { sqliteUtcText } from "./sqliteUtc.js";
import fs from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import express from "express";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  APP_MESSAGE_LOG_RETENTION_DAYS,
  APP_MESSAGE_NOTIFICATION_RETENTION_DAYS,
  appMessagesAttention,
  hasOpenAppMessage,
  insertAppMessage,
  listAppMessages,
  openAppMessageKeys,
  pruneAppMessages,
  raiseConditionOnce,
  resolveAppMessages,
  unreadNotificationCount,
} from "./appMessages.js";
import { db } from "./db.js";
import { backupTick, pruneAppMessagesAfterDailySnapshot, resetDbBackupStateForTest } from "./dbBackupScheduler.js";
import { registerSyncRoutes } from "./routes/sync.js";

// Fixtures dated in 1990 under their own titles, pruned with a `now` in 1990: every row of the fork's
// database is newer than any cutoff, so only these can go.
const PREFIX = "vitest-prune ";
const NOW = new Date("1990-09-01T12:00:00Z");
const DAY = 24 * 60 * 60_000;

function stamp(msBeforeNow: number): string {
  return sqliteUtcText(new Date(NOW.getTime() - msBeforeNow));
}

function insert(
  kind: "log" | "notification",
  title: string,
  msBeforeNow: number,
  read = false,
  resolved = false,
  conditionKey: string | null = null
): number {
  const created = stamp(msBeforeNow);
  return Number(
    db
      .prepare(`INSERT INTO app_messages (kind, title, body, created_at, read_at, resolved_at, condition_key) VALUES (?, ?, 'x', ?, ?, ?, ?)`)
      .run(kind, PREFIX + title, created, read ? created : null, resolved ? created : null, conditionKey).lastInsertRowid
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
    const readAtLimit = insert("notification", "n", APP_MESSAGE_NOTIFICATION_RETENTION_DAYS * DAY, true);
    const readPastLimit = insert("notification", "n", APP_MESSAGE_NOTIFICATION_RETENTION_DAYS * DAY + 1000, true);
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

  it("deletes an old condition once resolved, read or not; an open one stays even read", () => {
    const old = APP_MESSAGE_NOTIFICATION_RETENTION_DAYS * DAY + 1000;
    const resolvedUnread = insert("notification", "r", old, false, true, "vitest-prune:a");
    const openUnread = insert("notification", "r", old, false, false, "vitest-prune:b");
    const openRead = insert("notification", "r", old, true, false, "vitest-prune:c");
    const unreadFinding = insert("notification", "r", old);
    const newest = insert("notification", "r", DAY);
    expect(pruneAppMessages(NOW)).toEqual({ logs: 0, notifications: 1 });
    expect(surviving()).toEqual(new Set([openUnread, openRead, unreadFinding, newest]));
    expect(surviving().has(resolvedUnread)).toBe(false);
  });
});

describe("the order of what needs attention", () => {
  beforeEach(cleanUp);
  afterEach(cleanUp);

  it("is the newest day first and, inside a day, what each says, whichever was raised first", () => {
    const listed = () => appMessagesAttention().open.map((o) => o.message.title).filter((t) => t.startsWith(PREFIX));
    for (const titles of [["b", "a"], ["a", "b"]]) {
      cleanUp();
      titles.forEach((t, i) => insert("notification", t, 3000 - i * 1000, false, false, `vitest-order:${t}`));
      insert("notification", "0 older", 3 * DAY, false, false, "vitest-order:old");
      expect(listed()).toEqual(["a", "b", "0 older"].map((t) => PREFIX + t));
    }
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

  it("brings an open condition's text up to date in place: one notification, its date and read mark kept", () => {
    const rows = () => db.prepare(`SELECT id, title, body, created_at, read_at, resolved_at FROM app_messages WHERE condition_key = ? ORDER BY id`).all(KEY) as { id: number; body: string }[];
    expect(raiseConditionOnce(KEY, "vitest", "4 units short")).toBe(true);
    db.prepare(`UPDATE app_messages SET created_at = '1990-01-01 00:00:00', read_at = '1990-01-02 00:00:00' WHERE condition_key = ?`).run(KEY);
    const [first] = rows();
    expect(raiseConditionOnce(KEY, "vitest", "2 units short", { dryRun: true })).toBe(false);
    expect(rows()).toEqual([first]);
    expect(raiseConditionOnce(KEY, "vitest now", "2 units short")).toBe(false);
    expect(rows()).toEqual([{ ...first, title: "vitest now", body: "2 units short" }]);
    // The same facts write nothing.
    const changes = () => (db.prepare(`SELECT total_changes() AS n`).get() as { n: number }).n;
    const before = changes();
    raiseConditionOnce(KEY, "vitest now", "2 units short");
    expect(changes()).toBe(before);
    // Once resolved, the next raise is a new notification and the ended one keeps its text.
    resolveAppMessages(KEY);
    expect(raiseConditionOnce(KEY, "vitest", "again")).toBe(true);
    expect(rows().map((r) => r.body)).toEqual(["2 units short", "again"]);
  });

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

  it("refuses a log with a condition key: only notifications are resolved", () => {
    expect(() => insertAppMessage("log", `${PREFIX}cond`, "x", { conditionKey: KEY })).toThrow(/a log carries no condition key/);
    expect(hasOpenAppMessage(KEY)).toBe(false);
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
    expect(ours(before.open.map((c) => c.message), ids)).toEqual([open]);
    expect(ours(before.unread, ids)).toEqual([finding]);

    // As «mark all read» stamps them (only this file's rows: the fork's other notifications stay as they are).
    db.prepare(`UPDATE app_messages SET read_at = datetime('now') WHERE id IN (?, ?)`).run(open, finding);
    const after = appMessagesAttention();
    // Read, the open condition stays until it ends; the read finding leaves.
    expect(ours(after.open.map((c) => c.message), ids)).toEqual([open]);
    expect(ours(after.unread, ids)).toEqual([]);

    resolveAppMessages(KEY);
    expect(ours(appMessagesAttention().open.map((c) => c.message), ids)).toEqual([]);
  });

  it("a condition raised again while open is the same row: the newest text, unread, how often and since when", () => {
    const id = insertAppMessage("notification", "vitest-attention again", "1", { conditionKey: KEY })!;
    db.prepare(`UPDATE app_messages SET created_at = '2026-11-01 10:00:00', read_at = datetime('now') WHERE id = ?`).run(id);
    expect(insertAppMessage("notification", "vitest-attention again", "2", { conditionKey: KEY })).toBe(id);
    // The same words again add no log line.
    expect(insertAppMessage("notification", "vitest-attention again", "2", { conditionKey: KEY })).toBe(id);
    const ours = appMessagesAttention().open.filter((c) => c.message.condition_key === KEY);
    expect(ours).toHaveLength(1);
    expect(ours[0]).toMatchObject({ message: { id, body: "2", read_at: null }, open_count: 3, since: "2026-11-01 10:00:00" });
    const logs = db.prepare(`SELECT body, created_at FROM app_messages WHERE kind = 'log' AND title = 'vitest-attention again'`).all();
    expect(logs).toEqual([{ body: "1", created_at: "2026-11-01 10:00:00" }]);

    // Ended, the next one is a new row.
    resolveAppMessages(KEY);
    expect(insertAppMessage("notification", "vitest-attention again", "3", { conditionKey: KEY })).not.toBe(id);
  });

  it("says whether anything listed is unread, a condition raised again included", () => {
    // Every notification of the fork read (restored after), so only this test's rows decide.
    const unreadBefore = db.prepare(`SELECT id FROM app_messages WHERE kind = 'notification' AND read_at IS NULL`).all() as { id: number }[];
    try {
      db.prepare(`UPDATE app_messages SET read_at = datetime('now') WHERE kind = 'notification' AND read_at IS NULL`).run();
      expect(appMessagesAttention().has_unread).toBe(false);
      const id = insertAppMessage("notification", "vitest-attention flag", "1", { conditionKey: KEY })!;
      db.prepare(`UPDATE app_messages SET read_at = datetime('now') WHERE id = ?`).run(id);
      insertAppMessage("notification", "vitest-attention flag", "2", { conditionKey: KEY });
      expect(appMessagesAttention().has_unread).toBe(true);
      expect(unreadNotificationCount()).toBe(1);
      db.prepare(`UPDATE app_messages SET read_at = datetime('now') WHERE id = ?`).run(id);
      expect(appMessagesAttention().has_unread).toBe(false);
      insertAppMessage("notification", "vitest-attention flag", "finding");
      expect(appMessagesAttention().has_unread).toBe(true);
    } finally {
      const restore = db.prepare(`UPDATE app_messages SET read_at = NULL WHERE id = ?`);
      for (const r of unreadBefore) restore.run(r.id);
    }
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
      // `any` is the newest of EACH kind: a newer log never pushes the notification off the list.
      expect(listAppMessages("any", 1, "none").map((m) => m.id)).toEqual([log, note]);
    } finally {
      clean();
      db.prepare(`DELETE FROM jobs WHERE id = ?`).run(jobId);
    }
  });
});

describe("POST /api/messages/:id/read", () => {
  let server: Server;
  let base = "";
  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    registerSyncRoutes(app);
    server = await new Promise<Server>((resolve) => {
      const started: Server = app.listen(0, "127.0.0.1", () => resolve(started));
    });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  afterEach(() => {
    db.prepare(`DELETE FROM app_messages WHERE title LIKE ?`).run(`${PREFIX}read-one%`);
  });

  const post = async (id: number | string) => {
    const res = await fetch(`${base}/api/messages/${id}/read`, { method: "POST" });
    return { status: res.status, json: (await res.json()) as unknown };
  };
  const readAt = (id: number) => (db.prepare(`SELECT read_at FROM app_messages WHERE id = ?`).get(id) as { read_at: string | null }).read_at;

  it("marks only that notification read, and leaves the unread finding list", async () => {
    const one = insertAppMessage("notification", `${PREFIX}read-one a`, "1")!;
    const other = insertAppMessage("notification", `${PREFIX}read-one b`, "2")!;
    expect(await post(one)).toEqual({ status: 200, json: { marked: 1 } });
    expect(readAt(one)).not.toBeNull();
    expect(readAt(other)).toBeNull();
    const unread = appMessagesAttention().unread.map((m) => m.id);
    expect(unread).not.toContain(one);
    expect(unread).toContain(other);
    expect(await post(one)).toEqual({ status: 200, json: { marked: 0 } });
  });

  it("refuses a log, an unknown id and a malformed one", async () => {
    const log = insertAppMessage("log", `${PREFIX}read-one log`, "1")!;
    expect((await post(log)).status).toBe(404);
    expect((await post(999_999_999)).status).toBe(404);
    expect((await post("abc")).status).toBe(400);
  });
});

describe("POST /api/messages/resolve", () => {
  const KEY = "vitest-resolve:a";
  const clean = () => db.prepare(`DELETE FROM app_messages WHERE condition_key LIKE 'vitest-resolve:%'`).run();
  let server: Server;
  let base = "";
  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    registerSyncRoutes(app);
    server = await new Promise<Server>((resolve) => {
      const started: Server = app.listen(0, "127.0.0.1", () => resolve(started));
    });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  beforeEach(clean);
  afterEach(clean);

  const post = async (body: unknown) => {
    const res = await fetch(`${base}/api/messages/resolve`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as unknown };
  };

  it("resolves the condition's open notification and marks it read, and no other's", async () => {
    const a = insertAppMessage("notification", `${PREFIX}resolve`, "1", { conditionKey: KEY })!;
    const other = insertAppMessage("notification", `${PREFIX}resolve`, "3", { conditionKey: "vitest-resolve:b" })!;
    expect(await post({ condition_key: KEY })).toEqual({ status: 200, json: { resolved: 1 } });
    const rows = db.prepare(`SELECT id, read_at, resolved_at FROM app_messages WHERE id IN (?, ?) ORDER BY id`).all(a, other) as {
      id: number;
      read_at: string | null;
      resolved_at: string | null;
    }[];
    expect(rows.map((r) => [r.id, r.read_at != null, r.resolved_at != null])).toEqual([
      [a, true, true],
      [other, false, false],
    ]);
    expect(appMessagesAttention().open.some((c) => c.message.condition_key === KEY)).toBe(false);
  });

  it("refuses a condition with no open notification, and a body without a key", async () => {
    expect(await post({ condition_key: "vitest-resolve:none" })).toEqual({
      status: 404,
      json: { error: "No open notification reports the condition vitest-resolve:none" },
    });
    insertAppMessage("notification", `${PREFIX}resolve`, "1", { conditionKey: KEY });
    resolveAppMessages(KEY);
    expect((await post({ condition_key: KEY })).status).toBe(404);
    expect(await post({})).toEqual({ status: 400, json: { error: "condition_key required" } });
  });
});
