/**
 * A finding the coded rules write, with everything a rule leaves out filled in: it sends nothing to
 * a model and reproduces nothing. Free of the database, like the worker that writes one.
 */
import type { ConditionFindingSubmit } from "nw-tracker-contracts/requests/conditionFindings";

/** A finding without the fields the worker adds (the condition's episode, the job, the snapshot). */
export type FindingDraft = Omit<ConditionFindingSubmit, "condition_key" | "episode_message_id" | "basis_message_id" | "job_id" | "snapshot_at" | "answers_seen">;

/** The rules' finding and the answers it took into account (`answers_seen`). */
export type RulesFinding = { draft: FindingDraft; answers_seen: number[] };

type RulesDraftFields = Pick<FindingDraft, "verdict" | "confidence" | "summary" | "evidence"> & Partial<FindingDraft>;

/** The draft of `fields`, its summary and evidence cut to what the contract takes. */
export function rulesDraft(fields: RulesDraftFields): FindingDraft {
  return {
    options: [],
    questions: [],
    missing_evidence: null,
    expect_by: null,
    disclosure: "none",
    reproduced: null,
    reproduction: null,
    model: "rules",
    ...fields,
    summary: fields.summary.slice(0, 800),
    evidence: fields.evidence.slice(0, 20),
  };
}

/** {@link rulesDraft} as a family's rule returns it when it read no answer of the user's. */
export function ruleDecides(fields: RulesDraftFields): RulesFinding {
  return { draft: rulesDraft(fields), answers_seen: [] };
}
