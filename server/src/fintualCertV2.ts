/**
 * Fintual “certificado de transacciones” v2 accounts: cuotas in movements, valor cuota in fund_unit_daily.
 * Parallel to the older `import:excel|key=…` accounts still in the database.
 */
import { assetGroupBySlug } from "./assetGroupTree.js";
import { assetGroupIdForImportKind } from "./portfolioGroupTree.js";
import { fintualGoalById, fintualGoalByImportKey, fintualGoals, foldFintualGoalName, isFintualGoalImportKey } from "./fintualGoals.js";

export function assetGroupIdForFintualCertV2Notes(importNotes: string): number {
  const goal = fintualGoalByImportKey(importNotes);
  if (!goal) throw new Error(`Unknown Fintual cert v2 notes: ${importNotes}`);
  if (goal.apvLeafSlug) {
    const g = assetGroupBySlug(goal.apvLeafSlug);
    if (!g) throw new Error(`missing asset group ${goal.apvLeafSlug} for ${importNotes}`);
    return g.id;
  }
  return assetGroupIdForImportKind(goal.categorySlug);
}

export const FINTUAL_CERT_MOVEMENT_NOTE_PREFIX = "import:fintual|cert|movement";

export function isFintualCertV2AccountNotes(notes: string | null | undefined): boolean {
  return isFintualGoalImportKey(notes);
}

export function fintualCertV2SeriesKeyFromImportNotes(importNotes: string): string | null {
  return fintualGoalByImportKey(importNotes)?.seriesKey ?? null;
}

/**
 * The certificado account key of a live Fintual goal, by the goal's id alone (`fintual_goals`):
 * null for a goal the app does not track. The sync and valuation paths resolve goals only this
 * way — a goal's name is never evidence of which account it is.
 */
export function fintualCertGoalImportKeyById(goalId: string): string | null {
  return fintualGoalById(String(goalId).trim())?.importKey ?? null;
}

/**
 * The tracked goals whose name words an investment name carries, all of them (accents and case
 * folded; `fintual_goals.name_words`). The certificado's name is the only clue for a row whose
 * investment id no tracked goal carries.
 */
export function goalIdsByInvestmentName(name: string): string[] {
  const n = foldFintualGoalName(name);
  return fintualGoals()
    .filter((g) => g.nameWords.every((w) => n.includes(w)))
    .map((g) => g.goalId);
}

/**
 * The account key of a certificado de transacciones row: by its investment id when a tracked
 * goal carries it, else by its name — the certificado is the one source whose rows may carry an
 * id no live goal has (it lists every investment ever held). A name that meets two goals' rules
 * throws; one that meets none is an investment the app does not track (null).
 */
export function matchFintualCertificadoInvestment(investmentId: string, investmentName: string): string | null {
  const byId = fintualCertGoalImportKeyById(investmentId);
  if (byId) return byId;
  const ids = goalIdsByInvestmentName(investmentName);
  if (ids.length > 1) {
    throw new Error(
      `Fintual certificado: investment ${investmentId} «${investmentName}» matches ${ids.length} tracked goals by name (${ids.join(", ")})`
    );
  }
  const only = ids.length === 1 ? ids[0] : undefined;
  return only === undefined ? null : (fintualGoalById(only)?.importKey ?? null);
}
