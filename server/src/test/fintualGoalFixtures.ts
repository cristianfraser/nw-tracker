import { db } from "../db.js";

/**
 * The test database's tracked Fintual goals (`fintual_goals`): a new database has none. Invented goals
 * under the import keys that predate the table, whose series the tests price.
 */
const GOALS: readonly (readonly [string, string, string, string, string | null, string, string, number, string, 0 | 1, 0 | 1])[] = [
  ["9000001", "import:fintual|cert|key=reserva2", "Meta Reserva", "fondo_reserva", null, "reserva", "fintual_cert_reserva2", 1, "Very Conservative Streep", 0, 0],
  ["9000002", "import:fintual|cert|key=risky_norris", "Meta Viajes", "fintual_risky_norris", null, "meta viajes", "fintual_cert_risky_norris", 6, "Risky Norris", 1, 0],
  ["9000003", "import:fintual|cert|key=apv_a", "Meta Retiro", "apv_a", "retirement_apv_a__apv", "meta retiro", "fintual_cert_apv_a", 7, "Risky Norris", 1, 1],
  ["9000004", "import:fintual|cert|key=apv_b", "Meta Vejez", "apv_b", "retirement_apv_b__apv", "meta vejez", "fintual_cert_apv_b", 7, "Risky Norris", 1, 1],
];

export function ensureVitestFintualGoalFixtures(): void {
  const insert = db.prepare(
    `INSERT OR IGNORE INTO fintual_goals (goal_id, import_key, name, category_slug, apv_leaf_slug, name_words, series_key, public_serie, fund_name, rn_proxy, apv, display_order)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  GOALS.forEach((g, order) => insert.run(...g, order));
}
