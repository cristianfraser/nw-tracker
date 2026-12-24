import type { Database as DatabaseType } from "better-sqlite3";
import { writeLogTriggerSql } from "../markInputTriggers.js";

/** A goal declared from now on: `import:fintual|goal=<goal id>` (20 characters before the id). */
const KEYED_PREFIX = "import:fintual|goal=";

/** The role of a keyed goal account, from its import key; beside `account_roles_identity_ai`, which keeps the older keys. */
export const FINTUAL_GOAL_IDENTITY_TRIGGERS: readonly string[] = [
  `CREATE TRIGGER IF NOT EXISTS account_roles_fintual_goal_identity_ai AFTER INSERT ON accounts WHEN NEW.import_key IS NOT NULL BEGIN
  INSERT OR IGNORE INTO account_roles (account_id, role, param)
       SELECT NEW.id, 'fintual_goal', substr(NEW.import_key, ${KEYED_PREFIX.length + 1})
       WHERE substr(NEW.import_key, 1, ${KEYED_PREFIX.length}) = '${KEYED_PREFIX}' AND length(NEW.import_key) > ${KEYED_PREFIX.length};
END`,
  `CREATE TRIGGER IF NOT EXISTS account_roles_fintual_goal_identity_au AFTER UPDATE OF import_key ON accounts
  WHEN OLD.import_key IS NOT NEW.import_key BEGIN
  DELETE FROM account_roles WHERE account_id = NEW.id AND role = 'fintual_goal'
       AND substr(OLD.import_key, 1, ${KEYED_PREFIX.length}) = '${KEYED_PREFIX}'
       AND param = substr(OLD.import_key, ${KEYED_PREFIX.length + 1});
  INSERT OR IGNORE INTO account_roles (account_id, role, param)
       SELECT NEW.id, 'fintual_goal', substr(NEW.import_key, ${KEYED_PREFIX.length + 1})
       WHERE substr(NEW.import_key, 1, ${KEYED_PREFIX.length}) = '${KEYED_PREFIX}' AND length(NEW.import_key) > ${KEYED_PREFIX.length};
END`,
];

const COLUMNS = ["goal_id", "import_key", "name", "category_slug", "apv_leaf_slug", "name_words", "series_key", "public_serie", "fund_name", "rn_proxy", "apv", "display_order"];

/**
 * The goals the constant held until this migration, in its order: a row is written only where the
 * goal's account exists, so an install that never had them starts with none. The test database's
 * goals are these too (`test/fintualGoalFixtures.ts`).
 */
export const FINTUAL_GOALS_BEFORE_484: readonly (readonly [string, string, string, string, string | null, string, string, number, string, 0 | 1, 0 | 1])[] = [
  ["1164983", "import:fintual|cert|key=reserva2", "Reserva2", "fondo_reserva", null, "reserva", "fintual_cert_reserva2", 1, "Very Conservative Streep", 0, 0],
  ["2859", "import:fintual|cert|key=risky_norris", "caca daca", "fintual_risky_norris", null, "caca daca", "fintual_cert_risky_norris", 6, "Risky Norris", 1, 0],
  ["16749", "import:fintual|cert|key=apv_a", "mega caca", "apv_a", "retirement_apv_a__apv", "mega caca", "fintual_cert_apv_a", 7, "Risky Norris", 1, 1],
  ["78515", "import:fintual|cert|key=apv_b", "mega cbcb", "apv_b", "retirement_apv_b__apv", "mega cbcb", "fintual_cert_apv_b", 7, "Risky Norris", 1, 1],
];

/** Migration 484: the write-log triggers of `fintual_goals`, the keyed identity triggers, and the constant's goals as rows. */
export function runFintualGoals484(dbi: DatabaseType): void {
  for (const sql of writeLogTriggerSql("fintual_goals", COLUMNS, null)) dbi.exec(sql);
  for (const sql of FINTUAL_GOAL_IDENTITY_TRIGGERS) dbi.exec(sql);
  const held = dbi.prepare(`SELECT 1 FROM accounts WHERE import_key = ?`);
  const insert = dbi.prepare(
    `INSERT OR IGNORE INTO fintual_goals (goal_id, import_key, name, category_slug, apv_leaf_slug, name_words, series_key, public_serie, fund_name, rn_proxy, apv, display_order)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  FINTUAL_GOALS_BEFORE_484.forEach((g, order) => {
    if (held.get(g[1]) !== undefined) insert.run(...g, order);
  });
}
