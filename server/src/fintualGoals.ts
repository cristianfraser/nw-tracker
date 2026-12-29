/**
 * The Fintual goals the app tracks, read from `fintual_goals` in display order: each goal's fund
 * account (by its import key), Fintual's goal id, the account's name and leaf kind, its valor cuota
 * series, the public serie the official prices come from, and whether the Risky Norris basket
 * proxies it intraday. Every per-goal map and every series set (the proxied series, the APV
 * series, the public series) derives from the rows; an install with no goal has none of them.
 *
 * A goal is declared by `declareFintualGoal` (`fintualGoalDeclare.ts`), which writes its row and
 * creates its account under `import:fintual|goal=<goal id>`; the goals that predate the table keep
 * their `import:fintual|cert|key=…` keys (migration 484 wrote their rows).
 */
import { db } from "./db.js";
import { dbStateMemo } from "./dbStateMemo.js";

export type FintualGoal = Readonly<{
  importKey: string;
  goalId: string;
  name: string;
  /** Leaf kind slug (`apv_a` / `apv_b` stay distinct: `apv` alone matches both régimen leaves). */
  categorySlug: string;
  /** The régimen leaf of an APV goal (`leafAssetGroupIdForKindSlug('apv')` ties to apv-b). */
  apvLeafSlug: string | null;
  seriesKey: string;
  /**
   * The words a certificado investment's name must all carry to be this goal when its id is not
   * (folded by `foldFintualGoalName`): the certificado lists a goal's earlier investments under
   * other ids.
   */
  nameWords: readonly string[];
  /** Fintual's public `managed_fund_serie` id (official prices since inception). */
  publicSerie: number;
  /** The fund the goal holds, as Fintual names it (the fund page's sub-line). */
  fundName: string;
  /** The Risky Norris basket proxies the fund intraday (`riskyNorrisProxyMtm.ts`). */
  rnProxy: boolean;
  /** An APV régimen serie (the APV/RN ratio's numerator). */
  apv: boolean;
}>;

type GoalRow = {
  goal_id: string;
  import_key: string;
  name: string;
  category_slug: string;
  apv_leaf_slug: string | null;
  name_words: string;
  series_key: string;
  public_serie: number;
  fund_name: string;
  rn_proxy: number;
  apv: number;
};

type GoalIndex = Readonly<{
  goals: readonly FintualGoal[];
  byImportKey: ReadonlyMap<string, FintualGoal>;
  bySeriesKey: ReadonlyMap<string, FintualGoal>;
  byGoalId: ReadonlyMap<string, FintualGoal>;
  rnProxySeries: ReadonlySet<string>;
  rnApvSeries: ReadonlySet<string>;
}>;

function goalIndex(): GoalIndex {
  return dbStateMemo("fintual_goals", 0, () => {
    const rows = db
      .prepare(
        `SELECT goal_id, import_key, name, category_slug, apv_leaf_slug, name_words, series_key, public_serie, fund_name, rn_proxy, apv
           FROM fintual_goals ORDER BY display_order, goal_id`
      )
      .all() as GoalRow[];
    const goals: FintualGoal[] = rows.map((r) => ({
      importKey: r.import_key,
      goalId: r.goal_id,
      name: r.name,
      categorySlug: r.category_slug,
      apvLeafSlug: r.apv_leaf_slug,
      nameWords: r.name_words.split(" "),
      seriesKey: r.series_key,
      publicSerie: r.public_serie,
      fundName: r.fund_name,
      rnProxy: r.rn_proxy === 1,
      apv: r.apv === 1,
    }));
    return {
      goals,
      byImportKey: new Map(goals.map((g) => [g.importKey, g])),
      bySeriesKey: new Map(goals.map((g) => [g.seriesKey, g])),
      byGoalId: new Map(goals.map((g) => [g.goalId, g])),
      rnProxySeries: new Set(goals.filter((g) => g.rnProxy).map((g) => g.seriesKey)),
      rnApvSeries: new Set(goals.filter((g) => g.rnProxy && g.apv).map((g) => g.seriesKey)),
    };
  });
}

/** A goal or investment name as the name words are compared: lower case, without accents. */
export function foldFintualGoalName(name: string): string {
  return name
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{M}/gu, "");
}

/** Every tracked goal, in display order. */
export function fintualGoals(): readonly FintualGoal[] {
  return goalIndex().goals;
}

/** The key of a goal declared since the table exists: `import:fintual|goal=<goal id>`. */
export const FINTUAL_GOAL_KEYED_IMPORT_KEY_PREFIX = "import:fintual|goal=";
/** The key of a goal that predates the table: `import:fintual|cert|key=<slug>`. */
export const FINTUAL_GOAL_CERT_IMPORT_KEY_PREFIX = "import:fintual|cert|key=";

export function fintualGoalKeyedImportKey(goalId: string): string {
  return `${FINTUAL_GOAL_KEYED_IMPORT_KEY_PREFIX}${goalId}`;
}

/** True for a Fintual goal's fund account import key, of either form. */
export function isFintualGoalImportKey(importKey: string | null | undefined): boolean {
  return (
    typeof importKey === "string" &&
    (importKey.startsWith(FINTUAL_GOAL_CERT_IMPORT_KEY_PREFIX) || importKey.startsWith(FINTUAL_GOAL_KEYED_IMPORT_KEY_PREFIX))
  );
}

/** Whether the goal was declared from documents or by hand since the table exists, not migrated with a curated ledger. */
export const isDocumentGoal = (goal: Pick<FintualGoal, "importKey">): boolean => goal.importKey.startsWith(FINTUAL_GOAL_KEYED_IMPORT_KEY_PREFIX);

/** {@link isDocumentGoal} of an account. */
export function isDocumentGoalAccount(accountId: number): boolean {
  const row = db.prepare(`SELECT import_key AS importKey FROM accounts WHERE id = ? AND import_key IS NOT NULL`).get(accountId) as { importKey: string } | undefined;
  return row !== undefined && isDocumentGoal(row);
}

/** SQL: whether the column holds a Fintual goal's import key, of either form. */
export function fintualGoalImportKeySql(column: string): string {
  return `(${column} LIKE 'import:fintual|cert|key=%' OR ${column} LIKE 'import:fintual|goal=%')`;
}

export function fintualGoalByImportKey(importKey: string): FintualGoal | null {
  return goalIndex().byImportKey.get(importKey) ?? null;
}

export function fintualGoalById(goalId: string): FintualGoal | null {
  return goalIndex().byGoalId.get(goalId) ?? null;
}

/** Every series the Risky Norris basket proxies. */
export function riskyNorrisProxySeriesKeys(): ReadonlySet<string> {
  return goalIndex().rnProxySeries;
}

/** The proxied APV régimen series. */
export function riskyNorrisApvSeriesKeys(): ReadonlySet<string> {
  return goalIndex().rnApvSeries;
}

/** The goal whose fund account prices with `seriesKey`, or null for a series no goal holds. */
export function fintualGoalBySeriesKey(seriesKey: string): FintualGoal | null {
  return goalIndex().bySeriesKey.get(seriesKey) ?? null;
}
