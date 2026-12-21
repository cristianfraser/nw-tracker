/**
 * Condition triage findings as the client reads them (docs/condition-triage-plan.md §3.4, §3.5).
 * The stored shapes are `requests/conditionFindings.ts`; references in the model's text are
 * resolved by the server before a finding is served.
 */
import type {
  TriageDisclosure,
  TriageEvidence,
  TriageFactAction,
  TriageFixPattern,
  TriageOption,
  TriageOptionId,
  TriageQuestion,
  TriageReproduction,
  TriageVerdict,
} from "../requests/conditionFindings.js";

/** An answer the user gave the investigator (a question's, or a free note when `question_id` is null). */
export interface ConditionAnswerDto {
  id: number;
  finding_id: number | null;
  question_id: string | null;
  answer: string;
  created_at: string;
}

export interface ConditionFindingDto {
  id: number;
  condition_key: string;
  episode_message_id: number;
  basis_message_id: number;
  job_id: number | null;
  verdict: TriageVerdict;
  confidence: "high" | "medium" | "low";
  summary: string;
  evidence: TriageEvidence[];
  options: TriageOption[];
  questions: TriageQuestion[];
  missing_evidence: string | null;
  expect_by: string | null;
  answers_seen: number[];
  /** Questions of this finding the user has answered since (by question id). */
  answered_question_ids: string[];
  model: string;
  disclosure: TriageDisclosure;
  reproduced: boolean | null;
  reproduction: TriageReproduction | null;
  snapshot_at: string;
  created_at: string;
  applied_option: TriageOptionId | null;
  applied_at: string | null;
  applied_by: "user" | "auto" | null;
  confirmed_at: string | null;
  unconfirmed_at: string | null;
  undone_at: string | null;
  dismissed_at: string | null;
  disclosure_choice: "local" | "real" | null;
  /** A newer notification of the key exists than the one this finding investigated. */
  stale: boolean;
  /** Undo is possible: applied, not undone, every written movement and every set fact untouched. */
  can_undo: boolean;
  /** Per option: a prepared review exists (`ready`), is being built, or failed. */
  reviews: { option_id: TriageOptionId; kind: "code" | "data"; status: "building" | "ready" | "failed" }[];
  /** Every account an option's action names (its own and the counterpart), for the action's sentence. */
  accounts: { id: number; name: string; ticker: string | null }[];
  /** The kept shadow record of the call that made this finding (what the model was shown), served by `GET /api/conditions/triage/shadow/:job/:name/:file`. */
  shadow: { job_id: number; name: string } | null;
}

/** The triage state of an open condition on the attention list. */
export type ConditionTriageState = "queued" | "running" | null;

/** `GET /api/conditions/:key/findings`. */
export interface ConditionFindingsResponse {
  findings: ConditionFindingDto[];
  answers: ConditionAnswerDto[];
}

/** One write a fix made or would make, as the apply route reports it. */
export interface ConditionFixWrite {
  movement_id: number | null;
  account_id: number;
  occurred_on: string;
  flow_kind: string | null;
  amount: number;
  currency: string;
  units: number | null;
}

/** One fact a fix set or would set, as the apply route reports it: the value before (null: none on file) and after. */
export interface ConditionFactWrite {
  action_kind: TriageFactAction["kind"];
  /** The payer key, or the ticker. */
  subject: string;
  before: TriageFactAction["value"] | null;
  after: TriageFactAction["value"];
}

/** `POST /api/conditions/findings/:id/apply`. */
export interface ConditionFindingApplyResponse {
  dry_run: boolean;
  /** The movements a movement option wrote (empty for an option of facts). */
  writes: ConditionFixWrite[];
  /** The facts an option of facts set (empty for a movement option). */
  facts: ConditionFactWrite[];
  /** The judge on the live data: before and after the option. */
  proof: { before_diff: number; after_diff: number; within_tolerance: boolean };
  finding: ConditionFindingDto;
}

/** An amount cap and the currency it is counted in. */
export interface TriageFixAmountCap {
  amount: number;
  currency: string;
}

/** A kind of fix and where it stands on the ladder (§4.4). */
export interface TriageFixPatternDto {
  pattern: TriageFixPattern;
  mode: "ask" | "auto";
  confirmed_in_a_row: number;
  /** Earned: the user may switch it to automatic. */
  eligible: boolean;
  /** Its fixes write movements, so an automatic one needs an amount and a shares cap; false for a kind of fix that sets facts. */
  capped: boolean;
  /** The largest amount one action may move, in its currency's own units; an action in another currency is never automatic. */
  max_amount: TriageFixAmountCap | null;
  max_shares: number | null;
  /**
   * The caps the switch offers (§4.4): the largest amount (in the currency of the newest of them)
   * and the largest share count among the kind's last five confirmed fixes; null with none on file.
   */
  proposed_max_amount: TriageFixAmountCap | null;
  proposed_max_shares: number | null;
  promoted_at: string | null;
  demoted_at: string | null;
  demoted_reason: string | null;
}

/** `GET /api/conditions/auto-fixes`. */
export interface ConditionAutoFixesResponse {
  fixes: { finding: ConditionFindingDto; outcome: "confirmed" | "waiting" | "unconfirmed" | "undone" }[];
  patterns: TriageFixPatternDto[];
}

/** `GET /api/conditions/findings/:id/review?option=` (§4.6, §4.7). */
export interface ConditionFixReviewDto {
  finding_id: number;
  /** The condition the finding is about (for «Investigate again»). */
  condition_key: string;
  option_id: TriageOptionId;
  kind: "code" | "data";
  status: "building" | "ready" | "failed";
  branch: string | null;
  explanation: {
    what_went_wrong: string;
    why: string;
    the_fix: string;
    what_else: string;
    the_test: string;
  } | null;
  predicted: { endpoint: string; path: string }[];
  /** Each field that moved, with whether the prediction named it. */
  measured: { endpoint: string; path: string; before: unknown; after: unknown; predicted: boolean }[];
  /** Predicted but did not move. */
  predicted_not_moved: { endpoint: string; path: string }[];
  judge: { before_diff: number; after_diff: number; within_tolerance: boolean } | null;
  captures: { name: string; page: string; kind: "before" | "after" | "diff" | "gif_before" | "gif_after"; unchanged: boolean }[];
  diff_text: string | null;
  error: string | null;
  acknowledged_at: string | null;
  /** The commands «Take the fix» copies (code reviews only). */
  take_commands: string[] | null;
}
