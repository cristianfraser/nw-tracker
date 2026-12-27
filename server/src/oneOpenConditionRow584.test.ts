import Database from "better-sqlite3";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { runOneOpenConditionRow584 } from "./migrationHooks/oneOpenConditionRow584.js";

it("migration 584 leaves one open row per key, the oldest with the newest text, and refuses a second", () => {
  const dbi = new Database(":memory:");
  dbi.exec(`
    CREATE TABLE app_messages (id INTEGER PRIMARY KEY, kind TEXT, created_at TEXT DEFAULT (datetime('now')), title TEXT, body TEXT, read_at TEXT, job_id INTEGER, condition_key TEXT, resolved_at TEXT);
    CREATE INDEX idx_app_messages_open_condition ON app_messages (condition_key) WHERE kind = 'notification' AND resolved_at IS NULL;
    CREATE TABLE condition_findings (id INTEGER PRIMARY KEY, episode_message_id INTEGER, basis_message_id INTEGER);
    INSERT INTO app_messages VALUES
      (1, 'notification', '2097-01-01', 't', 'over', '2097-01-02', 1, 'zz:a', '2097-01-03'),
      (2, 'notification', '2097-02-01', 't', 'first', '2097-02-02', 2, 'zz:a', NULL),
      (3, 'notification', '2097-02-03', 't', 'second', NULL, 3, 'zz:a', NULL),
      (4, 'notification', '2097-02-05', 't', 'third', '2097-02-06', 4, 'zz:a', NULL),
      (5, 'notification', '2097-02-01', 't', 'alone', '2097-02-02', 5, 'zz:b', NULL),
      (6, 'notification', '2097-02-01', 't', 'keyless', NULL, NULL, NULL, NULL);
    INSERT INTO condition_findings VALUES (1, 2, 3), (2, 1, 1);
  `);
  // As the runner splits it: comments out, then on every semicolon.
  dbi.exec(readFileSync(new URL("../migrations/584_one_open_condition_row.sql", import.meta.url), "utf8").replace(/--[^\n]*/g, ""));

  expect(dbi.prepare(`SELECT id, kind, created_at, body, read_at, job_id, condition_key, raised_count, first_raised_at FROM app_messages ORDER BY id`).raw().all()).toEqual([
    [1, "notification", "2097-01-01", "over", "2097-01-02", 1, "zz:a", 1, null],
    [2, "notification", "2097-02-05", "third", null, 4, "zz:a", 3, "2097-02-01"],
    [3, "log", "2097-02-03", "second", null, 3, null, 1, null],
    [4, "log", "2097-02-01", "first", null, 2, null, 1, null],
    [5, "notification", "2097-02-01", "alone", "2097-02-02", 5, "zz:b", 1, null],
    [6, "notification", "2097-02-01", "keyless", null, null, null, 1, null],
  ]);
  expect(dbi.prepare(`SELECT episode_message_id, basis_message_id FROM condition_findings ORDER BY id`).raw().all()).toEqual([[2, 2], [1, 1]]);
  const raise = (key: string | null) => () => dbi.prepare(`INSERT INTO app_messages (kind, title, body, condition_key) VALUES ('notification', 't', 'b', ?)`).run(key);
  expect(raise("zz:b")).toThrow(/UNIQUE/);
  expect(raise(null)).not.toThrow();

  // The code of before 584, after a rollback: it raises with a plain insert.
  runOneOpenConditionRow584(dbi);
  raise("zz:b")();
  expect(dbi.prepare(`SELECT id, kind, body, condition_key FROM app_messages WHERE body = 'alone' OR condition_key = 'zz:b' ORDER BY id`).raw().all()).toEqual([
    [5, "log", "alone", null],
    [8, "notification", "b", "zz:b"],
  ]);
});
