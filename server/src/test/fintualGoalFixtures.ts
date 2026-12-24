import { db } from "../db.js";
import { FINTUAL_GOALS_BEFORE_490 } from "../migrationHooks/fintualGoals490.js";

/** The test database's tracked Fintual goals (`fintual_goals`): a new database has none. */
export function ensureVitestFintualGoalFixtures(): void {
  const insert = db.prepare(
    `INSERT OR IGNORE INTO fintual_goals (goal_id, import_key, name, category_slug, apv_leaf_slug, name_words, series_key, public_serie, fund_name, rn_proxy, apv, display_order)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  FINTUAL_GOALS_BEFORE_490.forEach((g, order) => insert.run(...g, order));
}
