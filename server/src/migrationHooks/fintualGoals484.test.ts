import fs from "node:fs";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { runFintualGoalRoles520 } from "./fintualGoalRoles520.js";
import { runFintualGoals484 } from "./fintualGoals484.js";

type Held = { slug: string; name: string; goalId?: string };

/** The general identity triggers as they stood, goals spelled out in them (invented ones), with another role beside. */
const pairs = "('import:buda|key=buda_clp', 'buda_wallet', ''), ('import:fintual|cert|key=apv_a', 'fintual_goal', '9000003'), ('import:fintual|cert|key=apv_b', 'fintual_goal', '9000004'), ('import:excel|key=property', 'property', '')";
const IDENTITY_TRIGGERS = [
  `CREATE TRIGGER account_roles_identity_ai AFTER INSERT ON accounts WHEN NEW.import_key IS NOT NULL BEGIN
  INSERT OR IGNORE INTO account_roles (account_id, role, param)
       SELECT NEW.id, column2, column3 FROM (VALUES ${pairs}) WHERE column1 = NEW.import_key;
END`,
  `CREATE TRIGGER account_roles_identity_au AFTER UPDATE OF import_key ON accounts
  WHEN OLD.import_key IS NOT NEW.import_key BEGIN
  DELETE FROM account_roles WHERE account_id = NEW.id AND EXISTS (
       SELECT 1 FROM (VALUES ${pairs})
       WHERE column1 = OLD.import_key AND column2 = account_roles.role AND column3 = account_roles.param);
  INSERT OR IGNORE INTO account_roles (account_id, role, param)
       SELECT NEW.id, column2, column3 FROM (VALUES ${pairs}) WHERE column1 = NEW.import_key;
END`,
];

/** A database with only what the migrations touch, as it stands when 484 runs. */
function databaseBefore484(held: readonly Held[]) {
  const dbi = new Database(":memory:");
  dbi.exec(`
    CREATE TABLE accounts (id INTEGER PRIMARY KEY, name TEXT, import_key TEXT);
    CREATE TABLE account_roles (account_id INTEGER, role TEXT, param TEXT, UNIQUE (account_id, role, param));
    CREATE TABLE mark_input_changes (source TEXT, account_id INTEGER, raw_date TEXT, kind TEXT);
  `);
  for (const h of held) {
    const id = dbi.prepare(`INSERT INTO accounts (name, import_key) VALUES (?, ?)`).run(h.name, `import:fintual|cert|key=${h.slug}`).lastInsertRowid;
    if (h.goalId) dbi.prepare(`INSERT INTO account_roles VALUES (?, 'fintual_goal', ?)`).run(id, h.goalId);
  }
  for (const sql of IDENTITY_TRIGGERS) dbi.exec(sql);
  dbi.exec(fs.readFileSync(new URL("../../migrations/484_fintual_goals.sql", import.meta.url), "utf8"));
  return dbi;
}

function migrated(held: readonly Held[], roles520 = false) {
  const dbi = databaseBefore484(held);
  runFintualGoals484(dbi);
  if (roles520) runFintualGoalRoles520(dbi);
  return dbi;
}

const rolesOf = (dbi: Database.Database) => dbi.prepare(`SELECT account_id, role, param FROM account_roles ORDER BY account_id, param`).all();

describe("migration 484", () => {
  it("writes a row for each goal account on file, its id from the account's role and its name from the account", () => {
    const dbi = migrated([
      { slug: "apv_a", name: "Meta Jubilación", goalId: "9000003" },
      { slug: "reserva2", name: "Reserva", goalId: "9000001" },
    ]);
    expect(dbi.prepare(`SELECT goal_id, import_key, name, name_words, series_key, public_serie, apv FROM fintual_goals ORDER BY display_order`).all()).toEqual([
      { goal_id: "9000001", import_key: "import:fintual|cert|key=reserva2", name: "Reserva", name_words: "reserva", series_key: "fintual_cert_reserva2", public_serie: 1, apv: 0 },
      { goal_id: "9000003", import_key: "import:fintual|cert|key=apv_a", name: "Meta Jubilación", name_words: "meta jubilacion", series_key: "fintual_cert_apv_a", public_serie: 7, apv: 1 },
    ]);
  });

  it("writes none on an install without them, and refuses an account that does not say its goal", () => {
    expect(migrated([]).prepare(`SELECT COUNT(*) AS n FROM fintual_goals`).get()).toEqual({ n: 0 });
    const dbi = databaseBefore484([{ slug: "apv_b", name: "Meta" }]);
    expect(() => runFintualGoals484(dbi)).toThrow(/0 fintual_goal role/);
  });
});

describe("a goal account's role follows its import key", () => {
  for (const roles520 of [false, true]) {
    it(`under import:fintual|goal=<id>, ${roles520 ? "after" : "before"} migration 520`, () => {
      const dbi = migrated([], roles520);
      dbi.prepare(`INSERT INTO accounts (id, import_key) VALUES (7, 'import:fintual|goal=4242')`).run();
      dbi.prepare(`INSERT INTO accounts (id, import_key) VALUES (8, 'import:fintual|goal=')`).run();
      expect(rolesOf(dbi)).toEqual([{ account_id: 7, role: "fintual_goal", param: "4242" }]);
      dbi.prepare(`UPDATE accounts SET import_key = 'import:fintual|goal=4343' WHERE id = 7`).run();
      expect(rolesOf(dbi)).toEqual([{ account_id: 7, role: "fintual_goal", param: "4343" }]);
      dbi.prepare(`UPDATE accounts SET import_key = NULL WHERE id = 7`).run();
      expect(rolesOf(dbi)).toEqual([]);
    });
  }

  it("under an older key it is its fintual_goals row's after migration 520, and no trigger names a goal", () => {
    const dbi = migrated([{ slug: "apv_a", name: "Meta", goalId: "9000077" }], true);
    const before = rolesOf(dbi);
    expect(before).toEqual([{ account_id: 1, role: "fintual_goal", param: "9000077" }]);
    const triggers = dbi.prepare(`SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'accounts' ORDER BY rowid`).all() as { name: string; sql: string }[];
    expect(triggers.map((t) => t.name)).toEqual([
      "account_roles_identity_ai",
      "account_roles_identity_au",
      "account_roles_fintual_goal_identity_ai",
      "account_roles_fintual_goal_identity_au",
    ]);
    expect(triggers.filter((t) => /900000[34]/.test(t.sql))).toEqual([]);

    dbi.prepare(`UPDATE accounts SET import_key = NULL WHERE id = 1`).run();
    expect(rolesOf(dbi)).toEqual([]);
    dbi.prepare(`UPDATE accounts SET import_key = 'import:fintual|cert|key=apv_a' WHERE id = 1`).run();
    expect(rolesOf(dbi)).toEqual(before);
    // A key no goal's row holds gives no role, where the trigger once wrote the goal it spelled out.
    dbi.prepare(`INSERT INTO accounts (id, import_key) VALUES (9, 'import:fintual|cert|key=apv_b'), (10, 'import:buda|key=buda_clp')`).run();
    expect(rolesOf(dbi).slice(1)).toEqual([{ account_id: 10, role: "buda_wallet", param: "" }]);
  });
});
