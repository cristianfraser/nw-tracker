/**
 * A Fintual goal a mail names before anything else knows it. An investment's or a withdrawal's mail
 * prints the goal's name and the money and cuotas that moved, never the goal's id or what it
 * holds. The money is a fact, so it is booked: the goal's fund account is created under
 * `import:fintual|goal-name=<name key>` ({@link ensureFintualNamedGoalAccount}), an account with
 * no fund series and so no value, whose row shows «history before <day> missing».
 *
 * The name is matched exactly, by its key ({@link fintualGoalNameKey}): one account of that name
 * is the goal, none creates it, two is a person's call (`fintual-goal-name:<name key>`). One goal may
 * be printed under several names: the others are in `fintual_goal_names`, learned where a source prints
 * the name beside the goal's id ({@link learnFintualGoalName}) or said once by the person
 * ({@link confirmFintualGoalName}). A name that only looks like a tracked goal's
 * ({@link fintualGoalsNameMayMean}) proposes the goal and never decides it.
 *
 * When Fintual's signed-in read lists the goal and its serie is proven (`fintualGoalDiscovery.ts`),
 * the account of any of its names is bound ({@link bindFintualNamedGoalAccount}): it takes the goal's key, whose
 * trigger gives the role, and the goal's declaration names and places it. Its `fintual_named_goals`
 * row stays, which is what lets its cuotas read «unknown» while only withdrawals are on file.
 */
import { collapseSpaces, foldAccents } from "nw-tracker-contracts";
import { placeAccount, removeAccountPlacement } from "./accountPlacement.js";
import { assetGroupBySlug } from "./assetGroupTree.js";
import { raiseConditionOnce, resolveAppMessages } from "./appMessages.js";
import { db } from "./db.js";
import { assignDefaultAccountColor, keepingDefaultAccountColor } from "./defaultColors.js";
import { goalIdsByInvestmentName } from "./fintualCertV2.js";
import { fintualGoalById, fintualGoalImportKeySql, fintualGoalKeyedImportKey, foldFintualGoalName, type FintualGoal } from "./fintualGoals.js";
import { repointMovementAccount } from "./movementWrites.js";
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

/** Every Fintual goal account (declared, or known by name) that goes by `name`: its own name, or another its goal is printed under. */
export function fintualGoalAccountsNamed(name: string): number[] {
  const key = fintualGoalNameKey(name);
  if (key === "") return [];
  const rows = db
    .prepare(`SELECT id, name FROM accounts WHERE ${fintualGoalImportKeySql("import_key")} OR import_key LIKE '${FINTUAL_NAMED_GOAL_IMPORT_KEY_PREFIX}%' ORDER BY id`)
    .all() as { id: number; name: string }[];
  const printed = db
    .prepare(`SELECT a.id FROM fintual_goal_names n JOIN fintual_goals g ON g.goal_id = n.goal_id JOIN accounts a ON a.import_key = g.import_key WHERE n.name_key = ?`)
    .all(key) as { id: number }[];
  return [...new Set([...rows.filter((r) => fintualGoalNameKey(r.name) === key), ...printed].map((r) => r.id))].sort((a, b) => a - b);
}

/** The accounts of the goals known only by name. */
export function fintualGoalsKnownByNameOnly(): { id: number; name: string }[] {
  return db.prepare(`SELECT id, name FROM accounts WHERE import_key LIKE '${FINTUAL_NAMED_GOAL_IMPORT_KEY_PREFIX}%' ORDER BY id`).all() as { id: number; name: string }[];
}

/** Whether the person said the name is of a goal of its own, whatever other goal it looks like. */
function isGoalOfItsOwn(nameKey: string): boolean {
  return db.prepare(`SELECT 1 FROM fintual_goal_names WHERE name_key = ? AND goal_id IS NULL`).get(nameKey) !== undefined;
}

/**
 * The tracked goals a name no account goes by may be another name of: those whose name words it all
 * carries, as the certificado files an earlier investment. Empty once the person said it is none.
 */
export function fintualGoalsNameMayMean(name: string): FintualGoal[] {
  if (isGoalOfItsOwn(fintualGoalNameKey(name))) return [];
  return goalIdsByInvestmentName(name).flatMap((id) => fintualGoalById(id) ?? []);
}

/**
 * The accounts mails created that may be this goal under an earlier name: declaring the goal beside
 * one could split its ledger in two, and its certificado would then book the same money again. With an
 * account waiting under a name of the goal, only those whose name carries all its words; with none,
 * every one whose name nothing explains (a goal renamed at Fintual shares no word with its old mails).
 * `listed`: the names of the read's other goals, which are theirs.
 */
export function unconfirmedNamesakesOfGoal(goalId: string, name: string, listed: ReadonlySet<string> = new Set()): { id: number; name: string }[] {
  const words = foldFintualGoalName(name).split(/\s+/).filter(Boolean);
  const own = new Set(namesOfGoal(goalId, name));
  const waiting = fintualGoalsKnownByNameOnly();
  const bound = waiting.some((a) => own.has(fintualGoalNameKey(a.name)));
  return waiting.filter((a) => {
    const key = fintualGoalNameKey(a.name);
    if (own.has(key) || listed.has(key) || db.prepare(`SELECT 1 FROM fintual_goal_names WHERE name_key = ?`).get(key) !== undefined) return false;
    const folded = foldFintualGoalName(a.name);
    return !bound || words.every((w) => folded.includes(w));
  });
}

/** The keys of every name on file of a goal, its own first. */
function namesOfGoal(goalId: string, name: string): string[] {
  const printed = db.prepare(`SELECT name_key FROM fintual_goal_names WHERE goal_id = ? ORDER BY id`).all(goalId) as { name_key: string }[];
  return [...new Set([fintualGoalNameKey(name), ...printed.map((r) => r.name_key)])];
}

/** Stores a name a source printed beside the goal's id. Its own account's name is not another name. */
export function learnFintualGoalName(goalId: string, name: string, source: "certificado" | "goals_read"): void {
  const key = fintualGoalNameKey(name);
  const goal = fintualGoalById(goalId);
  if (key === "" || !goal) return;
  const account = db.prepare(`SELECT name FROM accounts WHERE import_key = ?`).get(goal.importKey) as { name: string } | undefined;
  if (account && fintualGoalNameKey(account.name) === key) return;
  const added = db.prepare(`INSERT OR IGNORE INTO fintual_goal_names (name_key, goal_id, name, source) VALUES (?, ?, ?, ?)`).run(key, goalId, collapseSpaces(name), source).changes;
  if (added > 0 && fintualGoalAccountsNamed(name).length === 1) resolveAppMessages(fintualGoalNameConditionKey(name));
}

/**
 * Keeps a name the certificado printed or proved for the goal. The one it was declared by is kept too: while that
 * is the goal's own name nothing newer has named the goal, which Fintual's read then does ({@link restateFintualGoalFromRead}).
 */
export function nameFintualGoalFromCertificado(goalId: string, name: string): void {
  const key = fintualGoalNameKey(name);
  if (db.prepare(`SELECT 1 FROM fintual_goal_names WHERE name_key = ? AND goal_id = ?`).get(key, goalId) !== undefined) return;
  db.prepare(`INSERT INTO fintual_goal_names (name_key, goal_id, name, source) VALUES (?, ?, ?, 'certificado')`).run(key, goalId, collapseSpaces(name));
}

/**
 * Makes the account a mail created under `account.name` the goal's: the name is stored as one of the goal's, and the
 * account's movements go to the goal's account when there is one, declared or waiting under the goal's printed
 * name. With none it stays, and the goal's declaration takes it. Call it only on proof.
 */
export function joinFintualNamedGoalAccount(account: { id: number; name: string }, goalId: string, goalName: string): void {
  const goal = fintualGoalById(goalId);
  const waiting = () => namesOfGoal(goalId, goalName).flatMap((key) => (db.prepare(`SELECT id FROM accounts WHERE import_key = ?`).all(`${FINTUAL_NAMED_GOAL_IMPORT_KEY_PREFIX}${key}`) as { id: number }[]));
  const own = goal ? (db.prepare(`SELECT id FROM accounts WHERE import_key = ?`).get(goal.importKey) as { id: number } | undefined) : waiting().find((r) => r.id !== account.id);
  nameFintualGoalFromCertificado(goalId, account.name);
  if (own != null) {
    repointMovementAccount(account.id, own.id);
    // The dated sales of the goal go with their rows (`fintualFundSales.ts`): the account's deletion would forget them.
    db.prepare(`UPDATE fund_sales SET goal_account_id = ? WHERE goal_account_id = ?`).run(own.id, account.id);
    removeAccountPlacement(account.id);
    db.prepare(`DELETE FROM accounts WHERE id = ?`).run(account.id);
  }
  resolveAppMessages(fintualGoalNameConditionKey(account.name));
}

/**
 * The person's answer to whose name this is: the goal `goalId`'s, or (null) a goal's of its own; a new
 * answer replaces the last. A goal not declared yet takes the account waiting under the name when it is. Throws when the answer would
 * leave two accounts under the name, with what to settle first.
 */
export function confirmFintualGoalName(name: string, goalId: string | null): void {
  const key = fintualGoalNameKey(name);
  if (key === "") throw new Error("Fintual goal name: the name is empty");
  if (goalId != null && !/^\d+$/.test(goalId)) throw new Error(`Fintual goal name: «${goalId}» is not a goal id`);
  const shown = collapseSpaces(name);
  db.transaction(() => {
    db.prepare(`DELETE FROM fintual_goal_names WHERE name_key = ? AND source = 'person'`).run(key);
    const printed = db.prepare(`SELECT goal_id FROM fintual_goal_names WHERE name_key = ?`).all(key) as { goal_id: string }[];
    if (printed.some((r) => r.goal_id !== goalId)) {
      throw new Error(`Fintual goal name: Fintual prints «${shown}» for goal ${printed.map((r) => r.goal_id).join(" and ")}: nothing was changed`);
    }
    const goal = goalId == null ? null : fintualGoalById(goalId);
    const waiting = fintualGoalAccountsNamed(name);
    if (goalId != null) {
      const own = goal == null ? null : (db.prepare(`SELECT id FROM accounts WHERE import_key = ?`).get(goal.importKey) as { id: number } | undefined)?.id;
      if (goal != null && own == null) throw new Error(`Fintual goal name: goal ${goalId} has no account on file: nothing was changed`);
      const others = goal == null ? waiting.filter((id) => !isFintualGoalKnownByNameOnly(id)) : waiting.filter((id) => id !== own);
      if (others.length > 0) {
        throw new Error(
          `Fintual goal name: account ${others.join(", ")} already goes by «${shown}»` +
            (goal != null ? ` beside account ${own} of goal ${goalId}. Two ledgers of one goal are not joined here: move its movements first` : "") +
            ": nothing was changed"
        );
      }
    }
    db.prepare(`INSERT OR IGNORE INTO fintual_goal_names (name_key, goal_id, name, source) VALUES (?, ?, ?, 'person')`).run(key, goalId, shown);
    resolveAppMessages(fintualGoalNameConditionKey(name));
  })();
}

/** Every Fintual goal's fund account, declared or known by name. */
export function fintualGoalAccountIds(): number[] {
  return (
    db
      .prepare(`SELECT id FROM accounts WHERE ${fintualGoalImportKeySql("import_key")} OR import_key LIKE '${FINTUAL_NAMED_GOAL_IMPORT_KEY_PREFIX}%' ORDER BY id`)
      .all() as { id: number }[]
  ).map((r) => r.id);
}

/** Whether the account's goal is known only by the name a mail printed. */
export function isFintualGoalKnownByNameOnly(accountId: number): boolean {
  return db.prepare(`SELECT 1 FROM accounts WHERE id = ? AND import_key LIKE '${FINTUAL_NAMED_GOAL_IMPORT_KEY_PREFIX}%'`).get(accountId) !== undefined;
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

/** The command that answers whose name this is, less the answer. The name is a mail's text, so it is quoted whole. */
export function fintualGoalNameCommand(name: string): string {
  return `npm run fintual:goal-name -w nw-tracker-server -- --name='${collapseSpaces(name).replaceAll("'", `'\\''`)}'`;
}

/** A name that may be another name of a tracked goal: whose it is, the person says once. */
export function raiseFintualGoalNameUnconfirmed(name: string, goals: readonly { goalId: string; name: string }[]): void {
  const shown = collapseSpaces(name);
  const command = fintualGoalNameCommand(name);
  raiseConditionOnce(
    fintualGoalNameConditionKey(name),
    "Whose name is this Fintual goal's?",
    `Fintual's mails name a goal «${shown}», which may be another name of ${goals.map((g) => `goal ${g.goalId} «${g.name}»`).join(" or of ")}. ` +
      `Nothing is booked or joined by a likeness, so this waits for your answer, given once. ` +
      `If it is ${goals.length === 1 ? "that goal" : "one of them"}: ${command} --goal=${goals.length === 1 ? goals[0]!.goalId : "<its id>"} --apply. ` +
      `If it is another goal Fintual lists, state that one's id. Only if it is none of them, a goal of its own: ${command} --own --apply. ` +
      `The mails that name it then book on the next import.`
  );
}

/** The leaf a new goal is filed in: its APV régimen's when the mail states one, as its declaration would (`fintualGoalDeclare.ts`). */
function namedGoalLeafId(apvRegime: "a" | "b" | null): number {
  if (apvRegime == null) return assetGroupIdForImportKind(NAMED_GOAL_KIND_SLUG);
  const slug = `retirement_apv_${apvRegime}__apv`;
  const leaf = assetGroupBySlug(slug);
  if (!leaf) throw new Error(`Fintual goal by name: missing asset group ${slug}`);
  return leaf.id;
}

/** The account of the goal a mail names, created when no account carries the name. Throws on two. */
export function ensureFintualNamedGoalAccount(name: string, apvRegime: "a" | "b" | null = null): number {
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
        .run(namedGoalLeafId(apvRegime), shown, importKey, importKey).lastInsertRowid
    );
    db.prepare(`INSERT INTO fintual_named_goals (name_key, account_id) VALUES (?, ?)`).run(key, id);
    assignDefaultAccountColor(db, id);
    placeAccount(id);
    return id;
  })();
}

/**
 * Gives the account a mail created for `name`, or for another name on file of the goal, the key of the
 * goal Fintual's read lists under it. `namesakes`: how many goals of the read carry the name's key. With more than one nothing is
 * bound and the condition is raised: returns `"ambiguous"`. Returns the account bound, or null
 * when no account was waiting under the name.
 */
export function bindFintualNamedGoalAccount(goalId: string, name: string, namesakes: number): number | "ambiguous" | null {
  const waiting = namesOfGoal(goalId, name).flatMap((key) => (db.prepare(`SELECT id FROM accounts WHERE import_key = ?`).all(`${FINTUAL_NAMED_GOAL_IMPORT_KEY_PREFIX}${key}`) as { id: number }[]));
  if (waiting.length > 1) {
    throw new Error(`Fintual goal ${goalId}: accounts ${waiting.map((r) => r.id).join(", ")} were created under its names, and one goal has one account. Move their movements to one of them first`);
  }
  const row = waiting[0];
  if (row == null) return null;
  if (namesakes > 1) {
    raiseFintualGoalNameAmbiguous(name, `Fintual lists ${namesakes} goals named «${collapseSpaces(name)}», and an account created from a mail waits under that name.`);
    return "ambiguous";
  }
  const key = fintualGoalKeyedImportKey(goalId);
  keepingDefaultAccountColor(db, row.id, () => db.prepare(`UPDATE accounts SET import_key = ?, notes = ? WHERE id = ?`).run(key, key, row.id));
  resolveAppMessages(fintualGoalNameConditionKey(name));
  return row.id;
}

/**
 * The day a mail-born goal account's «history before … missing» mark names: its first movement,
 * while the account is still known only by name. Null for any other account: a declared goal's
 * ledger must add up (`fintualGoalUnits.ts`).
 */
export function fintualNamedGoalHistoryMissingBefore(accountId: number): string | null {
  const row = db
    .prepare(
      `SELECT (SELECT MIN(substr(m.occurred_on, 1, 10)) FROM movements m WHERE a.id IN (m.account_id, m.from_account_id, m.to_account_id)) AS first_day
       FROM fintual_named_goals g JOIN accounts a ON a.id = g.account_id
       WHERE g.account_id = ? AND a.import_key LIKE '${FINTUAL_NAMED_GOAL_IMPORT_KEY_PREFIX}%'`
    )
    .get(accountId) as { first_day: string | null } | undefined;
  return row?.first_day ?? null;
}
