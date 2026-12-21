import { afterAll, describe, expect, it } from "vitest";
import type { ConditionFindingDto, TriageFixPatternDto } from "nw-tracker-contracts/dto";
import type { TriageOption } from "nw-tracker-contracts/requests/conditionFindings";
import { db } from "../db.js";
import { jobPayload } from "../jobQueue.js";
import { mayAutoApply } from "./ladder.js";
import { MAX_CONDITIONS_PER_JOB, MAX_FAILED_ATTEMPTS_PER_EPISODE, MAX_RULES_CONDITIONS_PER_JOB, pickConditionsToTriage, type PickCondition, type PickFinding, type PickInputs } from "./picker.js";
import { enqueueConditionTriage, nextConditionTriagePickAtMs } from "./triageQueue.js";

const TODAY = "2096-05-10";

function inputs(over: Partial<PickInputs>): PickInputs {
  return { open: [], findings: new Map(), latestAnswerAt: new Map(), failedAttempts: new Map(), lastSkippedAt: new Map(), todayYmd: TODAY, manualKeys: [], ...over };
}

function finding(over: Partial<PickFinding> = {}): PickFinding {
  return {
    basis_message_id: 10,
    created_day: "2096-05-09",
    created_at: "2096-05-09 10:00:00",
    expect_by: null,
    blocking_unanswered: false,
    unconfirmed_at: null,
    set_aside: false,
    ...over,
  };
}

const C: PickCondition = { key: "broker-holding:fintual:ZZ", episode_message_id: 5, newest_message_id: 10, tier: "synthetic" };

describe("pickConditionsToTriage", () => {
  const cases: [string, Partial<PickInputs>, string | null][] = [
    ["an episode with no finding", { open: [C] }, "no_finding"],
    ["a finding with nothing new", { open: [C], findings: new Map([[5, finding()]]) }, null],
    ["notified again since its finding", { open: [{ ...C, newest_message_id: 11 }], findings: new Map([[5, finding()]]) }, "notified_again"],
    [
      "notified again the same Chile day as its finding",
      { open: [{ ...C, newest_message_id: 11 }], findings: new Map([[5, finding({ created_day: TODAY })]]) },
      null,
    ],
    ["answered since its finding", { open: [C], findings: new Map([[5, finding()]]), latestAnswerAt: new Map([[C.key, "2096-05-09 11:00:00"]]) }, "answered"],
    ["expect_by past", { open: [C], findings: new Map([[5, finding({ expect_by: "2096-05-09" })]]) }, "expect_by_passed"],
    ["expect_by past but a blocking question waits", { open: [C], findings: new Map([[5, finding({ expect_by: "2096-05-09", blocking_unanswered: true })]]) }, null],
    [
      "a blocking question waits but the condition was notified again",
      { open: [{ ...C, newest_message_id: 11 }], findings: new Map([[5, finding({ blocking_unanswered: true })]]) },
      "notified_again",
    ],
    ["an applied fix not confirmed", { open: [C], findings: new Map([[5, finding({ unconfirmed_at: "2096-05-09 12:00:00" })]]) }, "unconfirmed"],
    ["set aside, expect_by past", { open: [C], findings: new Map([[5, finding({ set_aside: true, expect_by: "2096-05-01" })]]) }, null],
    ["set aside, notified again", { open: [{ ...C, newest_message_id: 11 }], findings: new Map([[5, finding({ set_aside: true })]]) }, "notified_again"],
    ["three failed attempts", { open: [C], failedAttempts: new Map([[5, MAX_FAILED_ATTEMPTS_PER_EPISODE]]) }, null],
    ["a family of tier none", { open: [{ ...C, key: "db-backup", tier: "none" }] }, null],
    ["the triage's own condition, asked by hand", { open: [{ ...C, key: "condition-triage", tier: "none" }], manualKeys: ["condition-triage"] }, null],
    ["a rules-tier condition with no finding", { open: [{ ...C, key: "foreign-keys", tier: "rules" }] }, "no_finding"],
    [
      "a rules-tier condition whose «no coded rule fits» finding stands",
      { open: [{ ...C, key: "foreign-keys", tier: "rules" }], findings: new Map([[5, finding()]]) },
      null,
    ],
    ["asked by hand with nothing new", { open: [C], findings: new Map([[5, finding()]]), manualKeys: [C.key] }, "manual"],
  ];
  it.each(cases)("%s", (_name, over, reason) => {
    const picked = pickConditionsToTriage(inputs(over));
    expect(picked.map((p) => p.reason)).toEqual(reason == null ? [] : [reason]);
  });

  it("takes at most five, newest notification first", () => {
    const open = Array.from({ length: 7 }, (_, i) => ({ ...C, key: `broker-holding:fintual:Z${i}`, episode_message_id: 100 + i, newest_message_id: 200 + i }));
    const picked = pickConditionsToTriage(inputs({ open }));
    expect(picked).toHaveLength(MAX_CONDITIONS_PER_JOB);
    expect(picked.map((p) => p.newest_message_id)).toEqual([206, 205, 204, 203, 202]);
  });

  it("reaches the conditions left out before those already skipped, the longest skipped first", () => {
    const open = Array.from({ length: 7 }, (_, i) => ({ ...C, key: `broker-holding:fintual:Z${i}`, episode_message_id: 100 + i, newest_message_id: 200 + i }));
    const lastSkippedAt = new Map([106, 105, 104, 103, 102].map((id) => [id, id === 102 ? "2096-05-08 11:40:00" : "2096-05-09 11:40:00"]));
    const picked = pickConditionsToTriage(inputs({ open, lastSkippedAt }));
    expect(picked.map((p) => p.newest_message_id)).toEqual([201, 200, 202, 206, 205]);
  });

  it("takes rules-tier conditions first, without counting them against the five that may reach the model", () => {
    const model = Array.from({ length: 7 }, (_, i) => ({ ...C, key: `broker-holding:fintual:Z${i}`, episode_message_id: 100 + i, newest_message_id: 300 + i }));
    const rules = Array.from({ length: MAX_RULES_CONDITIONS_PER_JOB + 3 }, (_, i) => ({
      key: `error:${String(i).padStart(16, "0")}`,
      episode_message_id: 1000 + i,
      newest_message_id: 2000 + i,
      tier: "rules" as const,
    }));
    const none = { key: "server-down", episode_message_id: 9, newest_message_id: 9999, tier: "none" as const };
    const picked = pickConditionsToTriage(inputs({ open: [...model, none, ...rules] }));
    expect(picked.filter((p) => p.tier === "synthetic")).toHaveLength(MAX_CONDITIONS_PER_JOB);
    expect(picked.filter((p) => p.tier === "rules")).toHaveLength(MAX_RULES_CONDITIONS_PER_JOB);
    expect(picked.some((p) => p.key === none.key)).toBe(false);
    // Rules first (newest first among them), then the model-bound ones.
    expect(picked.slice(0, MAX_RULES_CONDITIONS_PER_JOB).every((p) => p.tier === "rules")).toBe(true);
    expect(picked[0]?.newest_message_id).toBe(2000 + MAX_RULES_CONDITIONS_PER_JOB + 2);
  });

  it("keeps every key asked for by hand, counting it toward its tier's cap", () => {
    const model = Array.from({ length: 7 }, (_, i) => ({ ...C, key: `broker-holding:fintual:Z${i}`, episode_message_id: 100 + i, newest_message_id: 300 + i }));
    const manualKeys = model.slice(0, 6).map((c) => c.key);
    const picked = pickConditionsToTriage(inputs({ open: model, manualKeys }));
    expect(picked.map((p) => p.key)).toEqual(manualKeys);
    expect(picked.every((p) => p.reason === "manual")).toBe(true);
  });
});

describe("enqueueConditionTriage", () => {
  const floor = (db.prepare(`SELECT COALESCE(MAX(id), 0) AS id FROM jobs`).get() as { id: number }).id;
  afterAll(() => {
    db.prepare(`DELETE FROM jobs WHERE id > ?`).run(floor);
  });

  it("adds keys to the waiting job's payload instead of replacing it", () => {
    const now = new Date("2096-05-10T11:00:00Z");
    const first = enqueueConditionTriage({ keys: ["broker-balance:1:usd"], manual: false, reason: "pick", notBefore: new Date("2096-05-10T11:40:00Z") }, now);
    enqueueConditionTriage({ keys: ["broker-holding:fintual:ZZ"], manual: true, reason: "manual" }, now);
    const again = enqueueConditionTriage({ keys: ["broker-balance:1:usd", "broker-balance:2:clp"], manual: false, reason: "pick" }, now);
    expect(again.id).toBe(first.id);
    expect(jobPayload(again)).toEqual({ keys: ["broker-balance:1:usd", "broker-balance:2:clp"], manual_keys: ["broker-holding:fintual:ZZ"], reviews: [] });
    // A manual key starts the waiting job at once.
    expect(again.not_before).toBeNull();
  });

  it("refuses a key the triage does not investigate", () => {
    expect(() => enqueueConditionTriage({ keys: ["condition-triage"], manual: true, reason: "x" }, new Date())).toThrow(/not one the triage investigates/);
  });
});

describe("mayAutoApply", () => {
  const option: TriageOption = {
    id: "a",
    label: "Book it",
    why: "",
    actions: [
      {
        kind: "movement_create",
        account_id: 1,
        body: { amount: 12.5, currency: "usd", units_delta: 0.5, flow_kind: "stock_buy" },
        expect_absent: { occurred_on: "2096-05-01", flow_kind: "stock_buy", amount: 12.5 },
      },
    ],
    code_pointers: [],
    pattern: "broker.listed_missing",
    proof: { before_diff: -0.5, after_diff: 0, within_tolerance: true },
  };
  const f = { verdict: "data_fix" as const, options: [option], questions: [] as ConditionFindingDto["questions"] };
  const auto: TriageFixPatternDto = {
    pattern: "broker.listed_missing",
    mode: "auto",
    confirmed_in_a_row: 5,
    eligible: true,
    capped: true,
    max_amount: { amount: 20, currency: "usd" },
    max_shares: 1,
    proposed_max_amount: null,
    proposed_max_shares: null,
    promoted_at: null,
    demoted_at: null,
    demoted_reason: null,
  };
  const ctx = { enabled: true, autoFixesToday: 0, minorOf: (a: number) => Math.round(a * 100) };

  it("applies a single proven option of an automatic kind within its caps", () => {
    expect(mayAutoApply(f, [auto], ctx)).toEqual({ apply: true, option });
  });
  it.each([
    ["the flag is off", f, [auto], { ...ctx, enabled: false }],
    ["the kind asks", f, [{ ...auto, mode: "ask" as const }], ctx],
    ["three already today", f, [auto], { ...ctx, autoFixesToday: 3 }],
    ["over the amount cap", f, [{ ...auto, max_amount: { amount: 10, currency: "usd" } }], ctx],
    // Same coin count (2000) in another currency: never measured against a cap in dollars.
    ["an action in another currency than the cap", f, [{ ...auto, max_amount: { amount: 2000, currency: "clp" } }], ctx],
    ["no amount cap", f, [{ ...auto, max_amount: null }], ctx],
    ["over the shares cap", f, [{ ...auto, max_shares: 0.1 }], ctx],
    ["a null cap", f, [{ ...auto, max_shares: null }], ctx],
    ["the alias over the shares cap", { ...f, options: [{ ...option, actions: [{ ...option.actions[0]!, body: { amount: 1, currency: "usd", unit_amount: 3 } }] }] }, [auto], ctx],
    ["a question", { ...f, questions: [{ id: "q1", text: "?", choices: [], blocks: false }] }, [auto], ctx],
    ["two options", { ...f, options: [option, { ...option, id: "b" as const }] }, [auto], ctx],
    ["an unproven option", { ...f, options: [{ ...option, proof: { ...option.proof!, within_tolerance: false } }] }, [auto], ctx],
    ["a model's option", { ...f, options: [{ ...option, pattern: null }] }, [auto], ctx],
  ])("waits for the user when %s", (_name, finding, patterns, c) => {
    expect(mayAutoApply(finding, patterns, c).apply).toBe(false);
  });
});

describe("when the 07:40 pick runs", () => {
  // 2096-05-10 07:40 in Santiago (UTC−4 in May).
  const slot = Date.parse("2096-05-10T11:40:00.000Z");
  const tomorrowSlot = Date.parse("2096-05-11T11:40:00.000Z");

  it("waits for today's slot while it is ahead", () => {
    expect(nextConditionTriagePickAtMs({ nowMs: slot - 60_000, todayYmd: TODAY, lastPickYmd: "2096-05-09" })).toBe(slot);
  });

  it("catches up at once past the slot when today's pick has not run (a server down at 07:40)", () => {
    expect(nextConditionTriagePickAtMs({ nowMs: slot + 3_600_000, todayYmd: TODAY, lastPickYmd: "2096-05-09" })).toBe(slot + 3_600_000);
    expect(nextConditionTriagePickAtMs({ nowMs: slot + 3_600_000, todayYmd: TODAY, lastPickYmd: null })).toBe(slot + 3_600_000);
  });

  it("does not pick again after a restart later in the day once today's pick ran", () => {
    expect(nextConditionTriagePickAtMs({ nowMs: slot + 13 * 3_600_000, todayYmd: TODAY, lastPickYmd: TODAY })).toBe(tomorrowSlot);
  });
});
