import type { Database as DatabaseType } from "better-sqlite3";
import { FINTUAL_GOAL_IDENTITY_TRIGGERS } from "./fintualGoals484.js";
import { reinstallTableTriggersInOrder } from "./tableTriggerReinstall.js";

/** One goal spelled out in the general identity triggers: its import key, the role and its goal id. */
const SPELLED_GOAL = /\('import:fintual\|cert\|key=[^']*', 'fintual_goal', '[^']*'\), /g;

const nameOf = (sql: string): string => /^CREATE TRIGGER IF NOT EXISTS (\S+)/.exec(sql)![1]!;

/** Migration 484's pair, with the role of a goal under any other key read from its `fintual_goals` row. */
function goalRoleTriggers(): Record<string, string> {
  const [insert, update] = FINTUAL_GOAL_IDENTITY_TRIGGERS as readonly [string, string];
  const fromRow = `
  INSERT OR IGNORE INTO account_roles (account_id, role, param)
       SELECT NEW.id, 'fintual_goal', goal_id FROM fintual_goals WHERE import_key = NEW.import_key;
END`;
  const dropOld = `
  DELETE FROM account_roles WHERE account_id = NEW.id AND role = 'fintual_goal'
       AND param IN (SELECT goal_id FROM fintual_goals WHERE import_key = OLD.import_key);`;
  return {
    [nameOf(insert)]: insert.replace(/\nEND$/, fromRow),
    [nameOf(update)]: update.replace(/ BEGIN(?=\n)/, ` BEGIN${dropOld}`).replace(/\nEND$/, fromRow),
  };
}

/** Migration 520: no trigger of `accounts` names a goal. The texts come from the installed ones, so nothing here does either. */
export function runFintualGoalRoles520(dbi: DatabaseType): void {
  const replacements: Record<string, string> = {};
  for (const name of ["account_roles_identity_ai", "account_roles_identity_au"]) {
    const row = dbi.prepare(`SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?`).get(name) as { sql: string } | undefined;
    if (!row) throw new Error(`migration 520: trigger ${name} is not installed`);
    const sql = row.sql.replace(SPELLED_GOAL, "");
    if (sql.includes("fintual_goal")) throw new Error(`migration 520: ${name} still names a Fintual goal`);
    replacements[name] = sql;
  }
  // SQLite stores the text without IF NOT EXISTS.
  for (const [name, sql] of Object.entries(goalRoleTriggers())) replacements[name] = sql.replace("CREATE TRIGGER IF NOT EXISTS", "CREATE TRIGGER");
  reinstallTableTriggersInOrder(dbi, "accounts", replacements, "migration 520");
}
