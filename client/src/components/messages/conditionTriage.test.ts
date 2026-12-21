import { describe, expect, it } from "vitest";
import type { ConditionFindingApplyResponse, ConditionFindingDto } from "nw-tracker-contracts/dto/conditionFindings";
import type { TriageAction, TriageOption } from "nw-tracker-contracts/requests/conditionFindings";
import i18n from "../../i18n";
import { actionSentence, canApply, codeFixBrief, factWriteSentence, isByHandOption, needsInput, proofLine, triageStatus } from "./conditionTriage";

function action(over: Record<string, unknown> = {}): TriageAction {
  return {
    kind: "movement_create",
    account_id: 7,
    body: { occurred_on: "2031-02-03", flow_kind: "stock_buy", units_delta: 0.0215, amount: 12.34, currency: "usd", ...over },
    expect_absent: { occurred_on: "2031-02-03", flow_kind: "stock_buy", amount: 12.34 },
  };
}

function option(over: Partial<TriageOption> = {}): TriageOption {
  return {
    id: "a",
    label: "Book it",
    why: "why",
    actions: [action()],
    code_pointers: [],
    pattern: null,
    proof: { before_diff: 0.0215, after_diff: 0, within_tolerance: true },
    ...over,
  };
}

function finding(over: Partial<ConditionFindingDto> = {}): ConditionFindingDto {
  return {
    id: 11,
    condition_key: "broker-balance:1:usd",
    episode_message_id: 1,
    basis_message_id: 1,
    job_id: 1,
    verdict: "data_fix",
    confidence: "high",
    summary: "s",
    evidence: [],
    options: [option()],
    questions: [],
    missing_evidence: null,
    expect_by: null,
    answers_seen: [],
    answered_question_ids: [],
    model: "m",
    disclosure: "synthetic",
    reproduced: true,
    reproduction: null,
    snapshot_at: "2031-02-03T10:00:00Z",
    created_at: "2031-02-03 10:00:00",
    applied_option: null,
    applied_at: null,
    applied_by: null,
    confirmed_at: null,
    unconfirmed_at: null,
    undone_at: null,
    dismissed_at: null,
    disclosure_choice: null,
    stale: false,
    can_undo: false,
    reviews: [],
    accounts: [],
    shadow: null,
    ...over,
  };
}

function preview(within: boolean): ConditionFindingApplyResponse {
  return { dry_run: true, writes: [], facts: [], proof: { before_diff: 1, after_diff: within ? 0 : 1, within_tolerance: within }, finding: finding() };
}

const t = (k: string, o?: Record<string, unknown>) => i18n.t(k, o);

describe("triageStatus", () => {
  it("shows the job's state first, then input needed, then the verdict, muted and older when stale", () => {
    expect(triageStatus(finding(), "running")?.key).toBe("activity.triage.status.investigating");
    expect(triageStatus(finding(), "queued")?.key).toBe("activity.triage.status.queued");
    expect(triageStatus(finding(), null)).toMatchObject({ key: "activity.triage.status.dataFix", tone: "active", older: false });
    expect(triageStatus(finding({ verdict: "code_bug" }), null)?.tone).toBe("bad");
    expect(triageStatus(finding({ stale: true }), null)).toMatchObject({ tone: "muted", older: true });
    expect(triageStatus(null, null)).toBeNull();
    expect(triageStatus(finding({ dismissed_at: "2031-02-04 00:00:00" }), null)).toBeNull();
  });

  it("asks for input on an unanswered question or two options that each close the difference", () => {
    const q = { id: "q1", text: "?", choices: [], blocks: false };
    expect(needsInput(finding({ questions: [q] }))).toBe(true);
    expect(needsInput(finding({ questions: [q], answered_question_ids: ["q1"] }))).toBe(false);
    expect(needsInput(finding({ options: [option(), option({ id: "b" })] }))).toBe(true);
    expect(needsInput(finding({ options: [option(), option({ id: "b", proof: null })] }))).toBe(false);
    expect(triageStatus(finding({ questions: [q] }), null)?.key).toBe("activity.triage.status.needsInput");
  });
});

describe("canApply", () => {
  it("needs a preview that closes the difference", () => {
    expect(canApply(finding(), "a", undefined)).toBe(false);
    expect(canApply(finding(), "a", preview(false))).toBe(false);
    expect(canApply(finding(), "a", preview(true))).toBe(true);
  });

  it("is off while a blocking question is unanswered, once applied (undone too), and once dismissed", () => {
    const blocking = { id: "q1", text: "?", choices: [], blocks: true };
    expect(canApply(finding({ questions: [blocking] }), "a", preview(true))).toBe(false);
    expect(canApply(finding({ questions: [blocking], answered_question_ids: ["q1"] }), "a", preview(true))).toBe(true);
    const nonBlocking = { ...blocking, blocks: false };
    expect(canApply(finding({ questions: [nonBlocking] }), "a", preview(true))).toBe(true);
    expect(canApply(finding({ applied_at: "2031-02-03 11:00:00", applied_option: "a" }), "a", preview(true))).toBe(false);
    expect(canApply(finding({ applied_at: "x", undone_at: "y" }), "a", preview(true))).toBe(false);
    expect(canApply(finding({ dismissed_at: "x" }), "a", preview(true))).toBe(false);
    expect(canApply(finding(), "b", preview(true))).toBe(false);
  });
});

describe("by-hand options", () => {
  it("a data fix with no action is by hand, and never applies", () => {
    const byHand = option({ actions: [], proof: null });
    expect(isByHandOption(finding(), byHand)).toBe(true);
    expect(isByHandOption(finding(), option())).toBe(false);
    expect(isByHandOption(finding({ verdict: "code_bug" }), option({ actions: [] }))).toBe(false);
    expect(canApply(finding({ options: [byHand] }), "a", preview(true))).toBe(false);
  });
});

describe("actionSentence", () => {
  it("builds the sentence from the structured fields with the shared formatters", () => {
    // Vitest renders Spanish (languagePreference.ts).
    const s = actionSentence(action({ counterpart_account_id: 8 }), [{ id: 7, name: "Acciones ZZ", ticker: "ZZ" }, { id: 8, name: "Caja USD", ticker: null }], t, (k) => i18n.exists(k));
    expect(s).toContain("Crear en Acciones ZZ (contra Caja USD)");
    expect(s).toContain("0,0215 ZZ");
    expect(s).toContain("2031-02-03");
    expect(s).toContain("Compra acciones");
    expect(s).toContain("0,0215");
    expect(s).toContain("US$12,34");
  });

  it("leaves units out when the body has none, and reads a missing field as a dash", () => {
    const s = actionSentence(action({ units_delta: undefined, amount: undefined }), [], t, (k) => i18n.exists(k));
    expect(s).not.toContain("0,0215");
    expect(s).toContain("la cuenta #7");
    expect(s).toMatch(/· —$/);
  });

  it("prints an unknown flow kind as it came", () => {
    expect(actionSentence(action({ flow_kind: "mystery_kind" }), [], t, (k) => i18n.exists(k))).toContain("mystery_kind");
  });
});

describe("proofLine", () => {
  it("says it closes the difference, or what it leaves", () => {
    expect(proofLine(option(), t)).toBe("Cierra la diferencia");
    expect(proofLine(option({ proof: { before_diff: 1, after_diff: 0.0012, within_tolerance: false } }), t)).toContain("0,0012");
    expect(proofLine(option({ proof: null }), t)).toBe("Sin prueba registrada");
  });
});

describe("codeFixBrief", () => {
  it("names the finding, option and pointers, and carries no figure from the data", () => {
    const o = option({ actions: [], code_pointers: [{ file: "server/src/x.ts", line: 12, change: "round the sum" }] });
    const brief = codeFixBrief(finding({ verdict: "code_bug", options: [o], summary: "off by 12,34 dollars" }), o);
    expect(brief).toContain("finding #11");
    expect(brief).toContain("broker-balance:1:usd");
    expect(brief).toContain("server/src/x.ts:12: round the sum");
    expect(brief).toContain("/api/conditions/broker-balance:1:usd/findings");
    expect(brief).toContain("failing test");
    expect(brief).not.toContain("12,34");
  });
});

describe("options of facts", () => {
  const payer: TriageAction = {
    kind: "dj1929_interest_payer_set",
    tax_year: 2031,
    payer_key: "broker:zz",
    value: { name: "ZZ Custody LLC", tax_id: null, country: "US" },
    expect_current: null,
  };
  const facts = option({ actions: [payer], proof: { before_diff: 3, after_diff: 2, within_tolerance: false } });

  it("say which fact goes from what to what", () => {
    expect(actionSentence(payer, [], t, (k) => i18n.exists(k))).toBe("Pagador de intereses broker:zz: — → ZZ Custody LLC · — · US");
    expect(
      factWriteSentence(
        { action_kind: "instrument_issuer_set", subject: "ZZ", before: { domicile: "Old St", city: "Oldtown" }, after: { domicile: "1 Example Plaza", city: "Springfield" } },
        t
      )
    ).toBe("Emisor de ZZ: Old St · Oldtown → 1 Example Plaza · Springfield");
  });

  it("count the problems they clear, and may be applied once a preview leaves fewer", () => {
    expect(proofLine(facts, t)).toBe("Problemas pendientes: 3 → 2");
    const f = finding({ options: [facts] });
    const progress: ConditionFindingApplyResponse = { ...preview(false), proof: { before_diff: 3, after_diff: 2, within_tolerance: false } };
    expect(canApply(f, "a", progress)).toBe(true);
    expect(canApply(f, "a", { ...progress, proof: { before_diff: 3, after_diff: 3, within_tolerance: false } })).toBe(false);
  });
});
