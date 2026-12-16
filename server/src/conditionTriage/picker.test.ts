import { afterAll, describe, expect, it } from "vitest";
import type { ConditionFindingDto, TriageFixPatternDto } from "nw-tracker-contracts/dto";
import type { TriageOption } from "nw-tracker-contracts/requests/conditionFindings";
import { db } from "../db.js";
import { jobPayload } from "../jobQueue.js";
import { mayAutoApply } from "./ladder.js";
import { MAX_CONDITIONS_PER_JOB, MAX_FAILED_ATTEMPTS_PER_EPISODE, pickConditionsToTriage, type PickFinding, type PickInputs } from "./picker.js";
import { enqueueConditionTriage } from "./triageQueue.js";

const TODAY = "2096-05-10";

function inputs(over: Partial<PickInputs>): PickInputs {
  return { open: [], findings: new Map(), latestAnswerAt: new Map(), failedAttempts: new Map(), todayYmd: TODAY, manualKeys: [], ...over };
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

const C = { key: "broker-balance:7:usd", episode_message_id: 5, newest_message_id: 10 };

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
    ["a family not on the allowlist", { open: [{ ...C, key: "db-backup" }] }, null],
    ["the triage's own condition, asked by hand", { open: [{ ...C, key: "condition-triage" }], manualKeys: ["condition-triage"] }, null],
    ["asked by hand with nothing new", { open: [C], findings: new Map([[5, finding()]]), manualKeys: [C.key] }, "manual"],
  ];
  it.each(cases)("%s", (_name, over, reason) => {
    const picked = pickConditionsToTriage(inputs(over));
    expect(picked.map((p) => p.reason)).toEqual(reason == null ? [] : [reason]);
  });

  it("takes at most five, newest notification first", () => {
    const open = Array.from({ length: 7 }, (_, i) => ({ key: `broker-holding:fintual:Z${i}`, episode_message_id: 100 + i, newest_message_id: 200 + i }));
    const picked = pickConditionsToTriage(inputs({ open }));
    expect(picked).toHaveLength(MAX_CONDITIONS_PER_JOB);
    expect(picked.map((p) => p.newest_message_id)).toEqual([206, 205, 204, 203, 202]);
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
