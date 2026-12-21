import { describe, expect, it } from "vitest";
import { conditionFindingSubmitSchema, type ConditionFindingSubmit, type TriageOption } from "./conditionFindings.js";
import { isFactAction, optionProofCloses } from "../triageActions.js";

function finding(options: TriageOption[]): ConditionFindingSubmit {
  return {
    condition_key: "grocery-receipt:vitest/one",
    episode_message_id: 1,
    basis_message_id: 1,
    verdict: "data_fix",
    confidence: "high",
    summary: "Synthetic summary",
    evidence: [],
    options,
    questions: [],
    missing_evidence: null,
    expect_by: null,
    answers_seen: [],
    disclosure: "none",
    reproduced: null,
    reproduction: null,
    model: "rules",
    snapshot_at: "2096-01-01T10:00:00.000Z",
    job_id: 1,
  };
}

const byHand: TriageOption = { id: "a", label: "Correct the printed date", why: "Synthetic why", actions: [], code_pointers: [], pattern: null, proof: null };

describe("by-hand options", () => {
  it("are a data fix's option with no action, and never carry a kind of fix the ladder counts", () => {
    expect(conditionFindingSubmitSchema.safeParse(finding([byHand])).success).toBe(true);
    const counted = conditionFindingSubmitSchema.safeParse(finding([{ ...byHand, pattern: "broker.listed_missing" }]));
    expect(counted.success).toBe(false);
    expect(counted.error?.issues[0]?.path).toEqual(["options", 0, "pattern"]);
  });
});

describe("options of facts", () => {
  const payer = {
    kind: "dj1929_interest_payer_set" as const,
    tax_year: 2027,
    payer_key: "broker:vitest",
    value: { name: "ZZ Custody LLC", tax_id: null, country: "US" },
    expect_current: null,
  };
  const movement = {
    kind: "movement_create" as const,
    account_id: 1,
    body: { amount: 1, currency: "usd" },
    expect_absent: { occurred_on: "2096-01-01", flow_kind: "deposit", amount: 1 },
  };
  const facts: TriageOption = { ...byHand, actions: [payer], pattern: "dj1929.interest_payer_from_file" };

  it("set facts or write movements, never both in one option", () => {
    expect(conditionFindingSubmitSchema.safeParse(finding([facts])).success).toBe(true);
    const mixed = conditionFindingSubmitSchema.safeParse(finding([{ ...facts, actions: [payer, movement] }]));
    expect(mixed.success).toBe(false);
    expect(mixed.error?.issues[0]?.path).toEqual(["options", 0, "actions"]);
    expect(conditionFindingSubmitSchema.safeParse(finding([{ ...facts, actions: [{ ...payer, payer_key: "Broker:X" }] }])).success).toBe(false);
  });

  it("close on progress, where a movement option needs the difference closed", () => {
    expect(isFactAction(payer)).toBe(true);
    expect(isFactAction(movement)).toBe(false);
    expect(optionProofCloses(facts, { before_diff: 3, after_diff: 2, within_tolerance: false })).toBe(true);
    expect(optionProofCloses(facts, { before_diff: 2, after_diff: 2, within_tolerance: false })).toBe(false);
    expect(optionProofCloses(facts, null)).toBe(false);
    const moves: TriageOption = { ...byHand, actions: [movement] };
    expect(optionProofCloses(moves, { before_diff: 3, after_diff: 2, within_tolerance: false })).toBe(false);
    expect(optionProofCloses(moves, { before_diff: 3, after_diff: 0, within_tolerance: true })).toBe(true);
  });
});
