/**
 * The finding of a `rules`-tier condition no coded rule decides (docs/everything-attention-plan.md
 * §4.2): the episode's, so it is not picked again until notified again or answered. Free of the
 * database: the worker (which never opens one) and the demo's generated triage history both write it.
 */
import { rulesDraft, type FindingDraft } from "./rulesDraft.js";

export const NO_RULE_FITS_SUMMARY = "No coded rule fits, and this family has no synthesizer.";

export function noRuleFitsDraft(missingEvidence: string): FindingDraft {
  return rulesDraft({
    verdict: "unknown",
    confidence: "low",
    summary: NO_RULE_FITS_SUMMARY,
    evidence: [],
    missing_evidence: missingEvidence.slice(0, 400),
  });
}
