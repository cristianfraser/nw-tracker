import fs from "node:fs";
import Database from "better-sqlite3";
import { expect, it } from "vitest";
import { FINTUAL_GOALS_BEFORE_484, runFintualGoals484 } from "./fintualGoals484.js";

/** A database with only what the migration touches, as it stands when 484 runs. */
function databaseBefore484(heldKeys: readonly string[]) {
  const dbi = new Database(":memory:");
  dbi.exec(`
    CREATE TABLE accounts (id INTEGER PRIMARY KEY, import_key TEXT);
    CREATE TABLE account_roles (account_id INTEGER, role TEXT, param TEXT, UNIQUE (account_id, role, param));
    CREATE TABLE mark_input_changes (source TEXT, account_id INTEGER, raw_date TEXT, kind TEXT);
  `);
  for (const key of heldKeys) dbi.prepare(`INSERT INTO accounts (import_key) VALUES (?)`).run(key);
  dbi.exec(fs.readFileSync(new URL("../../migrations/484_fintual_goals.sql", import.meta.url), "utf8"));
  runFintualGoals484(dbi);
  return dbi;
}

it("migration 484 moves in only the goals whose accounts exist, in the constant's order", () => {
  const held = [FINTUAL_GOALS_BEFORE_484[2]![1], FINTUAL_GOALS_BEFORE_484[0]![1]];
  const dbi = databaseBefore484(held);
  const rows = dbi.prepare(`SELECT goal_id, import_key FROM fintual_goals ORDER BY display_order`).all();
  expect(rows).toEqual([
    { goal_id: FINTUAL_GOALS_BEFORE_484[0]![0], import_key: held[1] },
    { goal_id: FINTUAL_GOALS_BEFORE_484[2]![0], import_key: held[0] },
  ]);
  expect(databaseBefore484([]).prepare(`SELECT COUNT(*) AS n FROM fintual_goals`).get()).toEqual({ n: 0 });
});

it("a keyed goal account takes and loses its role with its import key", () => {
  const dbi = databaseBefore484([]);
  const roles = () => dbi.prepare(`SELECT account_id, role, param FROM account_roles ORDER BY param`).all();
  dbi.prepare(`INSERT INTO accounts (id, import_key) VALUES (7, 'import:fintual|goal=4242')`).run();
  dbi.prepare(`INSERT INTO accounts (id, import_key) VALUES (8, 'import:fintual|goal=')`).run();
  expect(roles()).toEqual([{ account_id: 7, role: "fintual_goal", param: "4242" }]);
  dbi.prepare(`UPDATE accounts SET import_key = 'import:fintual|goal=4343' WHERE id = 7`).run();
  expect(roles()).toEqual([{ account_id: 7, role: "fintual_goal", param: "4343" }]);
  dbi.prepare(`UPDATE accounts SET import_key = NULL WHERE id = 7`).run();
  expect(roles()).toEqual([]);
});
