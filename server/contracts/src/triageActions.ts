/**
 * Two rules on a condition-triage fix's actions (docs/condition-triage-plan.md §4.1), shared by the
 * server and the client and free of zod (the client bundles it). A **fact action** sets a fact (a
 * DJ 1929 interest payer, an instrument's issuer address) instead of writing a movement. A proof
 * **closes** when the option does what it is for: a movement option closes the difference
 * (`within_tolerance`); an option of facts only makes progress — the judge counts the problems
 * left, and one fact rarely clears a whole year — so it closes when fewer remain after it. The
 * action shapes are `requests/conditionFindings.ts`.
 */

/** A fact action: sets a fact, writes no movement. */
export function isFactAction<A extends { kind: string }>(a: A): a is Exclude<A, { kind: "movement_create" }> {
  return a.kind !== "movement_create";
}

/** Whether an option sets facts (all its actions do: an option never mixes facts and movements). */
export function isFactOption(option: { actions: readonly { kind: string }[] }): boolean {
  return option.actions.length > 0 && option.actions.every(isFactAction);
}

/** Whether a proof says the option does what it is for (see the module header). */
export function optionProofCloses(
  option: { actions: readonly { kind: string }[] },
  proof: { before_diff: number; after_diff: number; within_tolerance: boolean } | null
): boolean {
  if (proof == null) return false;
  if (isFactOption(option)) return proof.after_diff < proof.before_diff;
  return proof.within_tolerance;
}
