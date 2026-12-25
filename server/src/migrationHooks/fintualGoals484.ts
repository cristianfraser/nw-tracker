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
 * What the four import keys the constant used held, in its order: the leaf kind, the APV leaf, and
 * the fund and public serie at Fintual. Whose goals they were is not here: each goal's id and name are
 * read from the database ({@link goalOnFile}).
 */
const LEGACY_GOAL_KEYS: readonly {
  slug: string;
  categorySlug: string;
  apvLeafSlug: string | null;
  publicSerie: number;
  fundName: string;
  rnProxy: 0 | 1;
  apv: 0 | 1;
}[] = [
  { slug: "reserva2", categorySlug: "fondo_reserva", apvLeafSlug: null, publicSerie: 1, fundName: "Very Conservative Streep", rnProxy: 0, apv: 0 },
  { slug: "risky_norris", categorySlug: "fintual_risky_norris", apvLeafSlug: null, publicSerie: 6, fundName: "Risky Norris", rnProxy: 1, apv: 0 },
  { slug: "apv_a", categorySlug: "apv_a", apvLeafSlug: "retirement_apv_a__apv", publicSerie: 7, fundName: "Risky Norris", rnProxy: 1, apv: 1 },
  { slug: "apv_b", categorySlug: "apv_b", apvLeafSlug: "retirement_apv_b__apv", publicSerie: 7, fundName: "Risky Norris", rnProxy: 1, apv: 1 },
];

/** A name as the certificado's names are compared with it, as `foldFintualGoalName` had it. */
const foldName = (name: string): string => name.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "").split(/\s+/).filter(Boolean).join(" ");

/** The goal of the account under `importKey`: its id is the account's `fintual_goal` role, its name the account's. Null without the account. */
function goalOnFile(dbi: DatabaseType, importKey: string): { goalId: string; name: string } | null {
  const account = dbi.prepare(`SELECT id, name FROM accounts WHERE import_key = ?`).get(importKey) as { id: number; name: string } | undefined;
  if (!account) return null;
  const roles = dbi.prepare(`SELECT param FROM account_roles WHERE account_id = ? AND role = 'fintual_goal'`).all(account.id) as { param: string }[];
  const goalId = roles[0]?.param;
  if (roles.length !== 1 || !goalId) {
    throw new Error(`migration 484: account ${account.id} (${importKey}) has ${roles.length} fintual_goal role(s), not the one that says its goal id`);
  }
  return { goalId, name: account.name };
}

/** Migration 484: the write-log triggers of `fintual_goals`, the keyed identity triggers, and a row for each goal whose account predates the table. */
export function runFintualGoals484(dbi: DatabaseType): void {
  for (const sql of writeLogTriggerSql("fintual_goals", COLUMNS, null)) dbi.exec(sql);
  for (const sql of FINTUAL_GOAL_IDENTITY_TRIGGERS) dbi.exec(sql);
  const insert = dbi.prepare(
    `INSERT INTO fintual_goals (goal_id, import_key, name, category_slug, apv_leaf_slug, name_words, series_key, public_serie, fund_name, rn_proxy, apv, display_order)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  LEGACY_GOAL_KEYS.forEach((k, order) => {
    const importKey = `import:fintual|cert|key=${k.slug}`;
    const goal = goalOnFile(dbi, importKey);
    if (!goal) return;
    insert.run(goal.goalId, importKey, goal.name, k.categorySlug, k.apvLeafSlug, foldName(goal.name), `fintual_cert_${k.slug}`, k.publicSerie, k.fundName, k.rnProxy, k.apv, order);
  });
}
