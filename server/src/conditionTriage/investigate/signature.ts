/**
 * The verdict signature (docs/condition-triage-plan.md §2.4): the facts of a slice that decide what
 * the check says and why, with every value left out. A reproduction counts only when its signature
 * equals the real one; `differs_in` names the fields that do not. Pure.
 */
import type { Explanation } from "./explain.js";
import type { ConditionSlice } from "./slice.js";

export type VerdictSignature = {
  family: string;
  /** The judge on the ledger as it stands. */
  within_tolerance: boolean;
  /** The sign of app − broker: -1, 0, 1. */
  diff_sign: number;
  /**
   * Every read's status and streak, oldest first; a read that differs also says whether its
   * difference is the newest's (`=`) or another (`~`), so a gap that steps is not one that stands.
   */
  reads: string[];
  /** Whether the newest read was compared against the broker's list. */
  list_compared: boolean;
  explanation: string;
  /** How many listed movements, and ledger movements, explain the difference. */
  explaining_listed: number;
  explaining_ledger: number;
  /** The movements' shapes, in date order: kind and legs by role. */
  movements: string[];
  /** The list problems' kinds and gates, in order. */
  list_problems: string[];
  split_hint: boolean;
};

export function verdictSignature(slice: ConditionSlice, explanation: Explanation): VerdictSignature {
  const newest = slice.reads.at(-1);
  return {
    family: slice.family,
    within_tolerance: slice.within_tolerance,
    diff_sign: slice.within_tolerance ? 0 : Math.sign(slice.diff),
    reads: slice.reads.map((r) => {
      const shape = r.status === "ok" ? "" : newest != null && Math.abs(r.diff - newest.diff) <= slice.tolerance ? "=" : "~";
      return `${r.status}/${r.streak}${shape}`;
    }),
    list_compared: newest?.list_compared_at != null,
    explanation: explanation.class,
    explaining_listed: explanation.missing.length,
    explaining_ledger: explanation.matching_movements.length,
    movements: slice.movements.map((m) => `${m.flow_kind ?? "-"}:${m.from_role ?? m.account_role ?? "-"}>${m.to_role ?? "-"}:${Math.sign(m.effect)}`),
    list_problems: slice.list_problems.map((p) => `${p.problem.kind}:${p.problem.gate ?? "-"}:${p.problem.listed?.kind ?? "-"}`),
    split_hint: slice.family === "broker-holding:" && slice.split_ratio != null,
  };
}

/** The fields where two signatures differ (empty: the reproduction holds). */
export function signatureDifferences(real: VerdictSignature, synthetic: VerdictSignature): string[] {
  return (Object.keys(real) as (keyof VerdictSignature)[]).filter((k) => JSON.stringify(real[k]) !== JSON.stringify(synthetic[k]));
}
