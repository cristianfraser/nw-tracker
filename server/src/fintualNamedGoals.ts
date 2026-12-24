/**
 * A Fintual goal a mail names before anything else knows it. A withdrawal's mail prints the
 * goal's name and the money (and cuotas) that left it, never the goal's id, its fund or what it
 * still holds. The money is a fact, so it is booked: the goal's fund account is created under
 * `import:fintual|goal-name=<name key>` ({@link ensureFintualNamedGoalAccount}), an account with
 * no fund series and so no value, whose row shows «history before <day> missing».
 *
 * The name is matched exactly, by its key ({@link fintualGoalNameKey}): one account of that name
 * is the goal, none creates it, two is a person's call (`fintual-goal-name:<name key>`).
 *
 * When Fintual's signed-in read lists the goal and its serie is proven (`fintualGoalDiscovery.ts`),
 * the account is bound ({@link bindFintualNamedGoalAccount}): it takes the goal's key, whose
 * trigger gives the role, and the goal's declaration names and places it. Its `fintual_named_goals`
 * row stays, which is what lets its cuotas read «unknown» while only withdrawals are on file.
 */
import { collapseSpaces, foldAccents } from "nw-tracker-contracts";
import { raiseConditionOnce, resolveAppMessages } from "./appMessages.js";
import { db } from "./db.js";
import { fintualGoalImportKeySql, fintualGoalKeyedImportKey } from "./fintualGoals.js";
import { assetGroupIdForImportKind } from "./portfolioGroupTree.js";

export const FINTUAL_NAMED_GOAL_IMPORT_KEY_PREFIX = "import:fintual|goal-name=";

/** The leaf a goal known only by name sits in until its declaration places it: Fintual's ordinary fund goals. */
const NAMED_GOAL_KIND_SLUG = "fintual_risky_norris";

/** A goal's name as two sources' spellings are compared: no accents, lower case, single spaces. */
export function fintualGoalNameKey(name: string): string {
  return collapseSpaces(foldAccents(name)).toLowerCase();
}

export function fintualNamedGoalImportKey(name: string): string {
  return `${FINTUAL_NAMED_GOAL_IMPORT_KEY_PREFIX}${fintualGoalNameKey(name)}`;
}

/** Every Fintual goal account (declared, or known by name) whose name has `name`'s key. */
export function fintualGoalAccountsNamed(name: string): number[] {
  const key = fintualGoalNameKey(name);
  if (key === "") return [];
  const rows = db
    .prepare(`SELECT id, name FROM accounts WHERE ${fintualGoalImportKeySql("import_key")} OR import_key LIKE '${FINTUAL_NAMED_GOAL_IMPORT_KEY_PREFIX}%' ORDER BY id`)
    .all() as { id: number; name: string }[];
  return rows.filter((r) => fintualGoalNameKey(r.name) === key).map((r) => r.id);
}

export function fintualGoalNameConditionKey(name: string): string {
  return `fintual-goal-name:${fintualGoalNameKey(name)}`;
}

/** Two goals carry one name: what a mail or a read that names it means is a person's call. */
export function raiseFintualGoalNameAmbiguous(name: string, what: string): void {
  raiseConditionOnce(
    fintualGoalNameConditionKey(name),
    "Two Fintual goals share a name",
    `${what} Fintual's mails name a goal only by its name, so nothing is booked or bound by it while two carry «${collapseSpaces(name)}». ` +
      `It ends when one is renamed at Fintual (the next read then tells them apart), or when the goal is declared by hand: npm run fintual:declare-goal -w nw-tracker-server.`
  );
}

/** The account of the goal a mail names, created when no account carries the name. Throws on two. */
export function ensureFintualNamedGoalAccount(name: string): number {
  const shown = collapseSpaces(name);
  const key = fintualGoalNameKey(name);
  if (key === "") throw new Error("Fintual goal by name: the name is empty");
  return db.transaction((): number => {
    const named = fintualGoalAccountsNamed(name);
    if (named.length > 1) throw new Error(`Fintual goal by name: ${named.length} accounts are named «${shown}»`);
    if (named[0] != null) return named[0];
    const importKey = fintualNamedGoalImportKey(name);
    const id = Number(
      db
        .prepare(`INSERT INTO accounts (asset_group_id, name, notes, import_key, exclude_from_group_totals) VALUES (?, ?, ?, ?, 0)`)
        .run(assetGroupIdForImportKind(NAMED_GOAL_KIND_SLUG), shown, importKey, importKey).lastInsertRowid
    );
    db.prepare(`INSERT INTO fintual_named_goals (name_key, account_id) VALUES (?, ?)`).run(key, id);
    return id;
  })();
}

/**
 * Gives the account a mail created for `name` the key of the goal Fintual's read lists under that
 * name. `namesakes`: how many goals of the read carry the name's key. With more than one nothing is
 * bound and the condition is raised: returns `"ambiguous"`. Returns the account bound, or null
 * when no account was waiting under the name.
 */
export function bindFintualNamedGoalAccount(goalId: string, name: string, namesakes: number): number | "ambiguous" | null {
  const row = db.prepare(`SELECT id FROM accounts WHERE import_key = ?`).get(fintualNamedGoalImportKey(name)) as { id: number } | undefined;
  if (row == null) return null;
  if (namesakes > 1) {
    raiseFintualGoalNameAmbiguous(name, `Fintual lists ${namesakes} goals named «${collapseSpaces(name)}», and an account created from a mail waits under that name.`);
    return "ambiguous";
  }
  const key = fintualGoalKeyedImportKey(goalId);
  db.prepare(`UPDATE accounts SET import_key = ?, notes = ? WHERE id = ?`).run(key, key, row.id);
  resolveAppMessages(fintualGoalNameConditionKey(name));
  return row.id;
}

/** True for an account a mail created by its goal's name, bound since or not. */
export function isFintualNamedGoalAccount(accountId: number): boolean {
  return db.prepare(`SELECT 1 FROM fintual_named_goals WHERE account_id = ?`).get(accountId) !== undefined;
}

/**
 * The day a mail-born goal account's «history before … missing» mark names: its first movement,
 * while the account is still known only by name, or holds more cuotas out than in (its deposits
 * are not on file yet). Null for any other account, and once its ledger holds its start.
 */
export function fintualNamedGoalHistoryMissingBefore(accountId: number): string | null {
  const row = db
    .prepare(
      `SELECT a.import_key,
              (SELECT MIN(substr(m.occurred_on, 1, 10)) FROM movements m WHERE a.id IN (m.account_id, m.from_account_id, m.to_account_id)) AS first_day,
              (SELECT COALESCE(SUM(CASE WHEN m.from_account_id = a.id THEN -CAST(m.units_delta AS REAL) ELSE CAST(m.units_delta AS REAL) END), 0)
                 FROM movements m WHERE m.units_delta IS NOT NULL AND a.id IN (m.account_id, m.from_account_id, m.to_account_id)) AS cuotas
       FROM fintual_named_goals g JOIN accounts a ON a.id = g.account_id WHERE g.account_id = ?`
    )
    .get(accountId) as { import_key: string; first_day: string | null; cuotas: number } | undefined;
  if (row == null || row.first_day == null) return null;
  const byNameOnly = row.import_key.startsWith(FINTUAL_NAMED_GOAL_IMPORT_KEY_PREFIX);
  return byNameOnly || row.cuotas < -1e-4 ? row.first_day : null;
}
