/**
 * The bank credits a person may say are the money of one withdrawal (pure). Nothing is chosen here: every credit that
 * fits is offered, and so is every group of one account and day that adds up to the withdrawal, a wire paid in parts.
 * Pesos are exact, the day is inside the withdrawal's own days, and a credit that names an institution is offered only
 * for that institution's withdrawals or an unplaced account's, as in the automatic search (`capitalReturns.ts`).
 */
import { groupsThatFit } from "./groupsThatFit.js";

export type OfferedWithdrawal = {
  movement_id: number;
  amount_clp: number;
  /** The credits' days, first and last. */
  from: string;
  to: string;
  institution: string;
  unplaced: boolean;
  /** The one account the money can be back on; null when it may be any. */
  account_id: number | null;
};

export type OfferedCredit = { movement_id: number; account_id: number; occurred_on: string; amount_clp: number; named: string | null };

/** By withdrawal, each set of credits that is its pesos: one credit first, nearest day first. */
export function capitalReturnOffers(
  withdrawals: readonly OfferedWithdrawal[],
  credits: readonly OfferedCredit[],
  refused: (withdrawalId: number, creditId: number) => boolean
): Map<number, number[][]> {
  const byDay = new Map<string, OfferedCredit[]>();
  for (const c of credits) {
    const key = `${c.occurred_on}|${c.account_id}`;
    byDay.set(key, [...(byDay.get(key) ?? []), c]);
  }
  const days = [...byDay.values()].sort((a, b) => (a[0]?.occurred_on ?? "").localeCompare(b[0]?.occurred_on ?? ""));
  const out = new Map<number, number[][]>();
  for (const w of withdrawals) {
    const may = (c: OfferedCredit) =>
      c.occurred_on >= w.from &&
      c.occurred_on <= w.to &&
      (w.account_id == null || c.account_id === w.account_id) &&
      (c.named == null || c.named === w.institution || w.unplaced) &&
      !refused(w.movement_id, c.movement_id);
    const fitting = days.map((day) => day.filter(may));
    const whole = fitting.flatMap((day) => day.filter((c) => c.amount_clp === w.amount_clp).map((c) => [c.movement_id]));
    const inParts = fitting.flatMap((day) =>
      groupsThatFit(
        day.filter((c) => c.amount_clp < w.amount_clp),
        (g) => g.reduce((sum, c) => sum + c.amount_clp, 0) === w.amount_clp
      ).map((g) => g.map((c) => c.movement_id))
    );
    if (whole.length + inParts.length > 0) out.set(w.movement_id, [...whole, ...inParts]);
  }
  return out;
}
