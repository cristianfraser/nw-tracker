/**
 * A triage fix that sets facts (docs/condition-triage-plan.md §4.1): Preview and Apply through the
 * fact's setter under its `expect_current` guard, the progress rule (`optionProofCloses`), Undo
 * putting the old value back only while the fact is what the fix wrote, the week that confirms it
 * and the ladder's automatic rule for an option of facts. The family's judge is stubbed to count
 * the fixture subjects without a fact. Synthetic fixtures only (`vitest-` keys, `ZZFA` tickers).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { TriageFixPatternDto } from "nw-tracker-contracts/dto";
import { triageOptionSchema, type ConditionFindingSubmit, type TriageOption } from "nw-tracker-contracts/requests/conditionFindings";
import { optionProofCloses } from "nw-tracker-contracts/triageActions";
import { insertAppMessage } from "../appMessages.js";
import { db } from "../db.js";
import { dj1929InterestPayer, setDj1929InterestPayer } from "../dj1929InterestPayers.js";
import { instrumentIssuer } from "../instrumentIssuers.js";
import { applyFindingOption, undoFinding } from "./apply.js";
import { writeFactAction } from "./factActions.js";
import { findingById, insertFinding } from "./findings.js";
import { mayAutoApply, settleFixOutcomes } from "./ladder.js";
import { buildMeasuredPayloads, payloadDifferences } from "../../scripts/conditionTriage/measure.js";

const KEY = "reminder:vitest-fact-actions";
const PAYER = "broker:vitestfacta";
const PAYER_B = "broker:vitestfactb";
const TICKER = "ZZFA";

vi.mock("./families/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./families/index.js")>();
  const { dj1929InterestPayer: payer } = await import("../dj1929InterestPayers.js");
  return {
    ...actual,
    // The stubbed check: one problem per fixture payer with no fact on file.
    judgeCondition: (key: string) => {
      if (!key.startsWith("reminder:vitest")) return actual.judgeCondition(key);
      const diff = ["broker:vitestfacta", "broker:vitestfactb"].filter((k) => payer(k) == null).length;
      return { diff, within_tolerance: diff === 0, read_id: 0 };
    },
  };
});

let jobId = 0;
let episode = 0;

function payerAction(key: string, name: string, expect: { name: string; tax_id: string | null; country: string } | null = null) {
  return { kind: "dj1929_interest_payer_set" as const, tax_year: 2027, payer_key: key, value: { name, tax_id: "00-0000999", country: "US" }, expect_current: expect };
}

function option(actions: TriageOption["actions"], pattern: TriageOption["pattern"] = "dj1929.interest_payer_from_file"): TriageOption {
  return triageOptionSchema.parse({ id: "a", label: "Set the payer", why: "the broker's file names it", actions, code_pointers: [], pattern, proof: null });
}

function postFinding(opt: TriageOption): number {
  const f: ConditionFindingSubmit = {
    condition_key: KEY,
    episode_message_id: episode,
    basis_message_id: episode,
    verdict: "data_fix",
    confidence: "high",
    summary: "vitest: a payer is missing",
    evidence: [],
    options: [opt],
    questions: [],
    missing_evidence: null,
    expect_by: null,
    answers_seen: [],
    disclosure: "none",
    reproduced: null,
    reproduction: null,
    model: "rules",
    snapshot_at: new Date().toISOString(),
    job_id: jobId,
  };
  return insertFinding(f);
}

function clearFacts(): void {
  db.prepare(`DELETE FROM dj1929_interest_payers WHERE payer_key IN (?, ?)`).run(PAYER, PAYER_B);
  db.prepare(`DELETE FROM instrument_issuers WHERE ticker = ?`).run(TICKER);
}

beforeAll(() => {
  clearFacts();
  db.prepare(
    `INSERT INTO market_symbols (ticker, quote_currency, market_kind, isin, display_symbol, name, exchange, instrument_type, source, verified_at)
     VALUES (?, 'usd', 'nyse', NULL, ?, NULL, NULL, NULL, 'declared', '2096-01-01T00:00:00.000Z')`
  ).run(TICKER, TICKER);
  jobId = Number(
    db
      .prepare(
        `INSERT INTO jobs (kind, status, reason, enqueued_by, resources_json, lease_ms, created_at)
         VALUES ('vitest.fact-actions', 'done', 'vitest', 'vitest', '[]', 60000, datetime('now'))`
      )
      .run().lastInsertRowid
  );
  const id = insertAppMessage("notification", "vitest: a reminder", "vitest", { conditionKey: KEY, jobId: null });
  if (id == null) throw new Error("the reminder's notification was not written");
  episode = id;
});

afterAll(() => {
  db.prepare(`DELETE FROM condition_findings WHERE condition_key = ?`).run(KEY);
  db.prepare(`DELETE FROM app_messages WHERE condition_key = ?`).run(KEY);
  db.prepare(`DELETE FROM jobs WHERE id = ?`).run(jobId);
  clearFacts();
  db.prepare(`DELETE FROM market_symbols WHERE ticker = ?`).run(TICKER);
  db.prepare(`UPDATE triage_fix_patterns SET mode = 'ask', confirmed_in_a_row = 0, demoted_at = NULL, demoted_reason = NULL WHERE pattern LIKE 'dj1929.%'`).run();
});

describe("a fact action", () => {
  it("writes only while the fact is what the fix expected", () => {
    clearFacts();
    expect(writeFactAction(payerAction(PAYER, "ZZ Custody LLC", { name: "Other", tax_id: null, country: "US" })).ok).toBe(false);
    const out = writeFactAction(payerAction(PAYER, " ZZ Custody LLC "));
    expect(out).toEqual({
      ok: true,
      write: { action_kind: "dj1929_interest_payer_set", subject: PAYER, before: null, after: { name: "ZZ Custody LLC", tax_id: "00-0000999", country: "US" } },
    });
    const issuer = { kind: "instrument_issuer_set" as const, tax_year: 2027, ticker: TICKER.toLowerCase(), value: { domicile: "1 Example Plaza", city: "Springfield" }, expect_current: null };
    expect(writeFactAction(issuer)).toMatchObject({ ok: true, write: { subject: TICKER, before: null } });
    expect(instrumentIssuer(TICKER)).toMatchObject({ domicile: "1 Example Plaza", city: "Springfield" });
    expect(writeFactAction({ ...issuer, value: { domicile: "a;b", city: "x" }, expect_current: issuer.value })).toMatchObject({ ok: false, refusal: { code: "refused_write" } });
    clearFacts();
  });

  it("an option of facts closes on progress; a movement option only within tolerance", () => {
    const facts = option([payerAction(PAYER, "ZZ")]);
    expect(optionProofCloses(facts, { before_diff: 2, after_diff: 1, within_tolerance: false })).toBe(true);
    expect(optionProofCloses(facts, { before_diff: 2, after_diff: 2, within_tolerance: false })).toBe(false);
    expect(optionProofCloses(facts, null)).toBe(false);
  });
});

describe("applying and undoing a fix of facts", () => {
  it("previews, applies, refuses an Undo once the fact moved, and undoes while it stands", () => {
    clearFacts();
    const id = postFinding(option([payerAction(PAYER, "ZZ Custody LLC")]));
    const preview = applyFindingOption(id, "a", { dryRun: true, by: "user" }, new Date());
    const write = {
      action_kind: "dj1929_interest_payer_set",
      subject: PAYER,
      before: null,
      after: { name: "ZZ Custody LLC", tax_id: "00-0000999", country: "US" },
    };
    expect(preview).toMatchObject({ ok: true, response: { dry_run: true, writes: [], facts: [write], proof: { before_diff: 2, after_diff: 1 } } });
    expect(dj1929InterestPayer(PAYER)).toBeNull();

    const applied = applyFindingOption(id, "a", { dryRun: false, by: "user" }, new Date());
    expect(applied).toMatchObject({ ok: true, response: { dry_run: false, facts: [write] } });
    expect(dj1929InterestPayer(PAYER)?.name).toBe("ZZ Custody LLC");
    expect(findingById(id).can_undo).toBe(true);

    // Something else changed the fact: the fix no longer owns it.
    setDj1929InterestPayer(PAYER, { name: "ZZ Changed LLC", taxId: null, country: "US" });
    expect(findingById(id).can_undo).toBe(false);
    expect(() => undoFinding(id)).toThrow(/changed since/);

    setDj1929InterestPayer(PAYER, { name: "ZZ Custody LLC", taxId: "00-0000999", country: "US" });
    expect(undoFinding(id).undone_at).not.toBeNull();
    expect(dj1929InterestPayer(PAYER)).toBeNull();
  });

  it("refuses an option that leaves as many problems", () => {
    clearFacts();
    setDj1929InterestPayer(PAYER, { name: "ZZ Custody LLC", taxId: null, country: "US" });
    const same = { name: "ZZ Custody LLC", tax_id: null, country: "US" };
    const id = postFinding(option([payerAction(PAYER, "ZZ Custody Two LLC", same)]));
    expect(applyFindingOption(id, "a", { dryRun: true, by: "user" }, new Date())).toMatchObject({ ok: false, refusal: { code: "does_not_close" } });
    clearFacts();
  });

  it("is confirmed once its facts stood a week, unconfirmed when something else changed one", () => {
    clearFacts();
    const kept = postFinding(option([payerAction(PAYER, "ZZ Custody LLC")]));
    expect(applyFindingOption(kept, "a", { dryRun: false, by: "user" }, new Date()).ok).toBe(true);
    const moved = postFinding(option([payerAction(PAYER_B, "ZZ Other LLC")]));
    expect(applyFindingOption(moved, "a", { dryRun: false, by: "user" }, new Date()).ok).toBe(true);
    settleFixOutcomes(new Date());
    expect(findingById(kept).confirmed_at).toBeNull();
    setDj1929InterestPayer(PAYER_B, { name: "ZZ Changed LLC", taxId: null, country: "US" });
    settleFixOutcomes(new Date(Date.now() + 8 * 86_400_000));
    expect(findingById(kept).confirmed_at).not.toBeNull();
    expect(findingById(moved).unconfirmed_at).not.toBeNull();
    clearFacts();
  });
});

describe("the ladder for an option of facts", () => {
  const auto: TriageFixPatternDto = {
    pattern: "dj1929.interest_payer_from_file",
    mode: "auto",
    confirmed_in_a_row: 5,
    max_amount: null,
    max_shares: null,
    promoted_at: null,
    demoted_at: null,
    demoted_reason: null,
    eligible: true,
    capped: false,
    proposed_max_amount: null,
    proposed_max_shares: null,
  };
  const input = { enabled: true, autoFixesToday: 0, minorOf: (a: number) => a };

  it("applies on its own without caps once its kind is automatic and its proof makes progress", () => {
    const o = { ...option([payerAction(PAYER, "ZZ")]), proof: { before_diff: 2, after_diff: 1, within_tolerance: false } };
    expect(mayAutoApply({ verdict: "data_fix", options: [o], questions: [] }, [auto], input)).toEqual({ apply: true, option: o });
    expect(mayAutoApply({ verdict: "data_fix", options: [{ ...o, proof: { before_diff: 1, after_diff: 1, within_tolerance: false } }], questions: [] }, [auto], input).apply).toBe(false);
    expect(mayAutoApply({ verdict: "data_fix", options: [o], questions: [] }, [{ ...auto, mode: "ask" }], input).apply).toBe(false);
  });
});

describe("the review of an option of facts", () => {
  it("measures the DJ 1929 of the año tributario before and after the facts are set", async () => {
    clearFacts();
    const o = option([payerAction(PAYER, "ZZ Custody LLC")]);
    const before = await buildMeasuredPayloads(o, false);
    expect(Object.keys(before)).toEqual(["/api/tax-return/dj1929?tax_year=2027"]);
    expect(dj1929InterestPayer(PAYER)).toBeNull();
    const after = await buildMeasuredPayloads(o, true);
    expect(dj1929InterestPayer(PAYER)?.name).toBe("ZZ Custody LLC");
    expect(Object.keys(after)).toEqual(Object.keys(before));
    expect(Array.isArray(payloadDifferences(before, after))).toBe(true);
    clearFacts();
  });
});
