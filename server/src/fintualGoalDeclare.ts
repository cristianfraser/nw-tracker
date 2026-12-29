/**
 * Declares a Fintual goal the app did not track: its `fintual_goals` row and its fund account,
 * under `import:fintual|goal=<goal id>` (the import key's trigger gives the `fintual_goal` role).
 * Every fact is stated by the caller, from what Fintual shows: nothing here reads the goal's fund
 * or serie from its name. Declaring the same goal again changes nothing; other facts for a goal on
 * file throw.
 */
import { db } from "./db.js";
import { assetGroupBySlug } from "./assetGroupTree.js";
import { ensureFintualCertV2Account } from "./fintualCertImport.js";
import { fintualGoalById, fintualGoalKeyedImportKey, foldFintualGoalName } from "./fintualGoals.js";
import { bindFintualNamedGoalAccount, fintualGoalNameCommand, fintualGoalNameKey, unconfirmedNamesakesOfGoal } from "./fintualNamedGoals.js";
import { assetGroupIdForImportKind } from "./portfolioGroupTree.js";

export type FintualGoalDeclaration = {
  goalId: string;
  name: string;
  /** The fund the goal holds, as Fintual names it. */
  fundName: string;
  /** Fintual's public `managed_fund_serie` id of the serie the goal holds. */
  publicSerie: number;
  /** The APV régimen, or null for a goal that is not APV. */
  apvRegime: "a" | "b" | null;
  /** The leaf kind of a goal that is not APV (an APV goal's is its régimen's). */
  categorySlug: string | null;
  /** The Risky Norris basket proxies the fund intraday. */
  rnProxy: boolean;
  /** The name keys of the read's other goals: an account waiting under one of them is not this goal's question. */
  listedNames?: ReadonlySet<string>;
};

/** An account a mail created may be the goal under another name: declaring it now could split the goal's ledger. */
export class FintualGoalNamesakeError extends Error {
  constructor(goalId: string, name: string, readonly accounts: readonly { id: number; name: string }[]) {
    super(
      `Fintual goal ${goalId} «${name}»: ${accounts.map((a) => `account ${a.id} «${a.name}»`).join(" and ")}, created from a mail, may be this goal. ` +
        `Say whose name it is first: ${fintualGoalNameCommand(accounts[0]!.name)} --goal=${goalId} --apply (its own id if it is another goal Fintual lists, --own if it is none)`
    );
  }
}

export type FintualGoalDeclared = { goalId: string; importKey: string; accountId: number; created: boolean };

const nameWordsOf = (name: string): string => foldFintualGoalName(name).split(/\s+/).filter(Boolean).join(" ");

/** The leaf of a goal: its régimen's, or that of its kind. Throws on a slug the tree does not have. */
function placeOf(goalId: string, apvRegime: "a" | "b" | null, kindSlug: string | null): { categorySlug: string; apvLeafSlug: string | null } {
  if ((apvRegime == null) === (kindSlug == null)) throw new Error(`Fintual goal ${goalId}: state the APV régimen or the leaf kind, one of the two`);
  const categorySlug = apvRegime ? `apv_${apvRegime}` : kindSlug!.trim();
  const apvLeafSlug = apvRegime ? `retirement_apv_${apvRegime}__apv` : null;
  if (apvLeafSlug) {
    if (!assetGroupBySlug(apvLeafSlug)) throw new Error(`Fintual goal ${goalId}: missing asset group ${apvLeafSlug}`);
  } else assetGroupIdForImportKind(categorySlug);
  return { categorySlug, apvLeafSlug };
}

export function declareFintualGoal(d: FintualGoalDeclaration): FintualGoalDeclared {
  if (!/^\d+$/.test(d.goalId)) throw new Error(`Fintual goal: «${d.goalId}» is not a goal id`);
  const name = d.name.trim();
  const fundName = d.fundName.trim();
  if (!name || !fundName) throw new Error(`Fintual goal ${d.goalId}: the name and the fund are required`);
  if (!Number.isInteger(d.publicSerie) || d.publicSerie <= 0) {
    throw new Error(`Fintual goal ${d.goalId}: «${d.publicSerie}» is not a public serie id`);
  }
  const { categorySlug, apvLeafSlug } = placeOf(d.goalId, d.apvRegime, d.categorySlug);
  const nameWords = nameWordsOf(name);
  const row = {
    importKey: fintualGoalKeyedImportKey(d.goalId),
    name,
    categorySlug,
    apvLeafSlug,
    nameWords,
    seriesKey: `fintual_goal_${d.goalId}`,
    publicSerie: d.publicSerie,
    fundName,
    rnProxy: d.rnProxy,
    apv: d.apvRegime != null,
  };
  return db.transaction((): FintualGoalDeclared => {
    const onFile = fintualGoalById(d.goalId);
    if (onFile) {
      const differs = (Object.keys(row) as (keyof typeof row)[]).filter((k) =>
        k === "nameWords" ? onFile.nameWords.join(" ") !== row.nameWords : onFile[k] !== row[k]
      );
      if (differs.length > 0) {
        throw new Error(`Fintual goal ${d.goalId} is on file with another ${differs.join(", ")}: nothing was changed`);
      }
      return { goalId: d.goalId, importKey: onFile.importKey, accountId: ensureFintualCertV2Account(onFile.importKey), created: false };
    }
    const unconfirmed = unconfirmedNamesakesOfGoal(d.goalId, name, d.listedNames);
    if (unconfirmed.length > 0) throw new FintualGoalNamesakeError(d.goalId, name, unconfirmed);
    // An account a mail created under a name of the goal is this goal's: it takes the goal's key, and is named and placed below.
    bindFintualNamedGoalAccount(d.goalId, name, 1);
    db.prepare(
      `INSERT INTO fintual_goals (goal_id, import_key, name, category_slug, apv_leaf_slug, name_words, series_key, public_serie, fund_name, rn_proxy, apv, display_order)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, (SELECT COALESCE(MAX(display_order), -1) + 1 FROM fintual_goals))`
    ).run(d.goalId, row.importKey, name, categorySlug, apvLeafSlug, nameWords, row.seriesKey, d.publicSerie, fundName, d.rnProxy ? 1 : 0, row.apv ? 1 : 0);
    return { goalId: d.goalId, importKey: row.importKey, accountId: ensureFintualCertV2Account(row.importKey), created: true };
  })();
}

/**
 * What a read of the goals says of one its certificado declared: the certificado prints the name of its day and
 * no kind, so the reserve waits among the ordinary goals and the régimen is the printed name's. The read's
 * statement stands, once: from then on the goal is on file as if the read had declared it, and a rename at
 * Fintual or a person's own name changes nothing here. Returns what changed, or null.
 */
export function restateFintualGoalFromRead(goalId: string, read: { name: string; apvRegime: "a" | "b" | null; categorySlug: string | null }): string | null {
  const goal = fintualGoalById(goalId);
  if (!goal || goal.apv !== (read.apvRegime != null)) return null;
  const mark = db.prepare(`SELECT id FROM fintual_goal_names WHERE goal_id = ? AND name_key = ? AND source = 'certificado'`).get(goalId, fintualGoalNameKey(goal.name)) as { id: number } | undefined;
  if (mark === undefined) return null;
  const name = read.name.trim();
  const place = placeOf(goalId, read.apvRegime, read.categorySlug);
  // The same name is not another name of the goal: the mark goes. Another stays as one of its earlier names.
  if (fintualGoalNameKey(name) === fintualGoalNameKey(goal.name)) db.prepare(`DELETE FROM fintual_goal_names WHERE id = ?`).run(mark.id);
  db.prepare(`UPDATE fintual_goals SET name = ?, name_words = ?, category_slug = ?, apv_leaf_slug = ? WHERE goal_id = ?`).run(name, nameWordsOf(name), place.categorySlug, place.apvLeafSlug, goalId);
  ensureFintualCertV2Account(goal.importKey);
  if (name === goal.name && place.categorySlug === goal.categorySlug) return null;
  return `goal ${goalId} «${goal.name}», declared by its certificado, is «${name}» (${place.categorySlug})`;
}
