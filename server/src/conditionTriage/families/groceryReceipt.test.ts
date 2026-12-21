/**
 * The grocery receipt family's rules (docs/everything-attention-plan.md §5.2): each rule on its own
 * slice, and the slice cut from synthetic rows only (`vitest-grocery-` documents, a temp card
 * master billing a Jumbo merchant in 2037, a `vitest-grocery-` listing document). The fixtures sit
 * in 2037: far from the Vitest person's lines, and inside the years a card line's date is read as
 * written (a four-digit year outside 1990–2038 reads as its first two digits).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { conditionFindingSubmitSchema } from "nw-tracker-contracts/requests/conditionFindings";
import { insertLines } from "../../cards/lineWrites.js";
import { db } from "../../db.js";
import { clearAggregationCache } from "../../cacheRegistry.js";
import { createTempCardMaster, deleteTempCardMaster } from "../../test/tempCardMaster.js";
import type { RulesFinding } from "../investigate/explain.js";
import {
  PAID_ANOTHER_WAY_QUESTION,
  PAID_WITH_THIS_CARD_QUESTION,
  WHICH_BRANCH_QUESTION,
  explainGroceryReceipt,
  type GroceryReceiptSlice,
} from "./groceryReceipt.js";
import { familyRules } from "./index.js";

type Row = GroceryReceiptSlice["row"];
type Card = NonNullable<GroceryReceiptSlice["card"]>;

const NO_ANSWERS = { answers: [] };
const TODAY = "2037-03-01";
const PURCHASE = "2037-03-10";

const failedRow: Row = {
  document: "generic/vitest-grocery-failed",
  state: "failed",
  failure_code: "impossible_date",
  purchased_at: null,
  chain: null,
  paid_amount_minor: null,
  paid_currency: null,
  paid_with: null,
  last_movement_status: null,
};

const waitingRow: Row = {
  document: "generic/vitest-grocery-waiting",
  state: "waiting",
  failure_code: null,
  purchased_at: `${PURCHASE} 17:04:00`,
  chain: "jumbo",
  paid_amount_minor: 12_345,
  paid_currency: "clp",
  paid_with: "card",
  last_movement_status: "awaiting_card_line",
};

const line = (line_id: number, day: string, amount_minor: number) => ({ line_id, account_id: 7, day, amount_minor, currency: "clp", merchant: "JUMBO VITEST" });

function card(over: Partial<Card> = {}): Card {
  return { purchase_day: PURCHASE, paid_minor: 12_345, currency: "clp", lines: [], cards: [{ account_id: 7, read: { day: "2037-03-15", ref: "ingest_documents:card.unbilled_movements|vitest" } }], ...over };
}

function slice(row: Row, c: Card | null = null): GroceryReceiptSlice {
  return { key: `grocery-receipt:${row.document}`, row, today: TODAY, card: c };
}

/** The draft as the worker posts it passes the contract (by-hand shape, expect_by only on transient, caps). */
function expectValid(r: RulesFinding | null): RulesFinding {
  if (r == null) throw new Error("expected a finding, the rules decided nothing");
  const parsed = conditionFindingSubmitSchema.safeParse({
    ...r.draft,
    condition_key: "grocery-receipt:vitest",
    episode_message_id: 1,
    basis_message_id: 1,
    answers_seen: r.answers_seen,
    snapshot_at: "2037-03-01T12:00:00.000Z",
    job_id: 1,
  });
  expect(parsed.error?.issues ?? []).toEqual([]);
  return r;
}

const answer = (question: string) => ({ answers: [{ id: 1, finding_id: 1, question_id: "q1", answer: "yes", question }] });

describe("the grocery receipt rules", () => {
  it("R1: an impossible printed date is a by-hand fix, with no action and no pattern", () => {
    const r = expectValid(explainGroceryReceipt(slice(failedRow), NO_ANSWERS));
    expect(r.draft.verdict).toBe("data_fix");
    expect(r.draft.options).toHaveLength(1);
    expect(r.draft.options[0]).toMatchObject({ label: "Correct the printed date", actions: [], pattern: null, proof: null });
    expect(r.draft.options[0]?.why).toContain("cfraser/grocery-receipts/staged/vitest-grocery-failed");
  });

  it("R2: any other code says what is missing; a null code fires no rule", () => {
    const r = expectValid(explainGroceryReceipt(slice({ ...failedRow, failure_code: "no_total" }), NO_ANSWERS));
    expect(r.draft.verdict).toBe("unknown");
    expect(r.draft.missing_evidence).toContain("total line");
    expect(r.draft.missing_evidence).toContain("remove it from the groceries page if it is no receipt");
    expect(explainGroceryReceipt(slice({ ...failedRow, failure_code: null }), NO_ANSWERS)).toBeNull();
  });

  it("R3: a line on another day with exactly the paid pesos is a likely misread date, the line as evidence", () => {
    const r = expectValid(explainGroceryReceipt(slice(waitingRow, card({ lines: [line(901, "2037-03-13", 12_345)] })), NO_ANSWERS));
    expect(r.draft.verdict).toBe("data_fix");
    expect(r.draft.options[0]).toMatchObject({ label: "The printed date is likely misread", actions: [], pattern: null });
    expect(r.draft.summary).toContain("2037-03-13");
    expect(r.draft.evidence.map((e) => e.ref)).toContain("cc_statement_lines:901");
  });

  it("R3 matches only the exact amount", () => {
    for (const amount of [12_344, 12_346, 1_234_500]) {
      const r = explainGroceryReceipt(slice(waitingRow, card({ lines: [line(902, "2037-03-13", amount)] })), NO_ANSWERS);
      expect(r?.draft.verdict, String(amount)).not.toBe("data_fix");
    }
  });

  it("a line on the purchase day with the exact amount fires nothing: the next import pairs it", () => {
    expect(explainGroceryReceipt(slice(waitingRow, card({ lines: [line(903, PURCHASE, 12_345), line(904, "2037-03-13", 12_345)] })), NO_ANSWERS)).toBeNull();
  });

  it("R4: a line on the purchase day with another amount asks whether part was paid another way, once", () => {
    const s = slice(waitingRow, card({ lines: [line(905, PURCHASE, 10_000)] }));
    const r = expectValid(explainGroceryReceipt(s, NO_ANSWERS));
    expect(r.draft.verdict).toBe("unknown");
    expect(r.draft.questions).toEqual([{ id: "q1", text: PAID_ANOTHER_WAY_QUESTION, choices: ["yes", "no", "the printed total is misread"], blocks: true }]);
    expect(r.draft.evidence.find((e) => e.ref === "cc_statement_lines:905")?.note).toContain("2345 clp");
    expect(explainGroceryReceipt(s, answer(PAID_ANOTHER_WAY_QUESTION))).toBeNull();
  });

  it("R5: no line and a listing read before the purchase day + 2 is transient; expect_by follows the newest read", () => {
    const at = (day: string) => explainGroceryReceipt(slice(waitingRow, card({ cards: [{ account_id: 7, read: { day, ref: "ingest_documents:card.unbilled_movements|vitest" } }] })), NO_ANSWERS);
    const r = expectValid(at("2037-03-11"));
    expect(r.draft.verdict).toBe("transient");
    expect(r.draft.expect_by).toBe("2037-03-14");
    expect(at("2037-03-08")?.draft.expect_by).toBe("2037-03-11");
    // Never before tomorrow: a passed expect_by is taken up again every morning.
    const late = explainGroceryReceipt({ ...slice(waitingRow, card({ cards: [{ account_id: 7, read: { day: "2037-03-08", ref: "r" } }] })), today: "2037-03-20" }, NO_ANSWERS);
    expect(late?.draft.expect_by).toBe("2037-03-21");
  });

  it("R6: no line though every listing was read past the purchase asks whether it was paid with this card", () => {
    const s = slice(waitingRow, card({ lines: [line(906, "2037-03-14", 999)] }));
    const r = expectValid(explainGroceryReceipt(s, NO_ANSWERS));
    expect(r.draft.questions[0]).toMatchObject({ text: PAID_WITH_THIS_CARD_QUESTION, choices: ["yes", "another card", "cash"] });
    expect(r.draft.evidence.some((e) => e.kind === "read")).toBe(true);
    expect(explainGroceryReceipt(s, answer(PAID_WITH_THIS_CARD_QUESTION))).toBeNull();
    // No listing read on file: nothing to decide on.
    expect(explainGroceryReceipt(slice(waitingRow, card({ cards: [{ account_id: 7, read: null }] })), NO_ANSWERS)).toBeNull();
  });

  it("R7: a branch the merchant map does not know asks which branch it is", () => {
    const r = expectValid(explainGroceryReceipt(slice({ ...waitingRow, chain: "lider", last_movement_status: "pending_branch" }), NO_ANSWERS));
    expect(r.draft.questions[0]?.text).toBe(WHICH_BRANCH_QUESTION);
    expect(explainGroceryReceipt(slice({ ...waitingRow, last_movement_status: "pending_branch" }), answer(WHICH_BRANCH_QUESTION))).toBeNull();
  });

  it("a waiting receipt not paid with the chain's card, or with no card side, fires no rule", () => {
    expect(explainGroceryReceipt(slice({ ...waitingRow, paid_with: "cash" }), NO_ANSWERS)).toBeNull();
    expect(explainGroceryReceipt(slice({ ...waitingRow, last_movement_status: null }), NO_ANSWERS)).toBeNull();
  });
});

describe("the grocery receipt slice", () => {
  const DOCS = {
    failed: "generic/vitest-grocery-cut-failed",
    nullCode: "generic/vitest-grocery-cut-null",
    waiting: "generic/vitest-grocery-cut-waiting",
    other: "generic/vitest-grocery-cut-other",
  };
  const LISTING_REF = "vitest-grocery-listing.json";
  let cardId = 0;

  const insertRow = (document: string, fields: Partial<Row>) =>
    db
      .prepare(
        `INSERT INTO store_receipt_backlog_findings
           (document, state, finding, failure_code, purchased_at, chain, paid_amount_minor, paid_currency, paid_with, last_movement_status)
         VALUES (@document, @state, 'vitest', @failure_code, @purchased_at, @chain, @paid_amount_minor, @paid_currency, @paid_with, @last_movement_status)`
      )
      .run({ ...waitingRow, ...fields, document });

  const cleanUp = () => {
    db.prepare(`DELETE FROM store_receipt_backlog_findings WHERE document LIKE 'generic/vitest-grocery-%'`).run();
    db.prepare(`DELETE FROM ingest_documents WHERE source_ref LIKE 'vitest-grocery-%'`).run();
  };

  beforeAll(() => {
    cleanUp();
    cardId = createTempCardMaster({ issuer: "santander", last4: "8831", key: "vitest-grocery-receipt" });
    insertLines(cardId, {
      lines: [
        // A Jumbo purchase on the card earlier in the window's lookback: the chain bills this card.
        { transaction_date: "2037-02-20", merchant: "JUMBO VITEST SANTIAGO", currency: "clp" as const, amount: 4_321, raw_line: "vitest-grocery-a" },
        // The receipt's pesos, three days after its printed date.
        { transaction_date: "2037-03-13", merchant: "JUMBO VITEST SANTIAGO", currency: "clp" as const, amount: 12_345, raw_line: "vitest-grocery-b" },
        // Another merchant with the same pesos: not the chain's line.
        { transaction_date: "2037-03-12", merchant: "VITEST OTHER SHOP", currency: "clp" as const, amount: 54_321, raw_line: "vitest-grocery-c" },
      ],
      errors: [],
    });
    clearAggregationCache();
    insertRow(DOCS.failed, { state: "failed", failure_code: "impossible_date", purchased_at: null, chain: null, paid_amount_minor: null, paid_currency: null, paid_with: null, last_movement_status: null });
    insertRow(DOCS.nullCode, { state: "failed", failure_code: null, purchased_at: null, chain: null, paid_amount_minor: null, paid_currency: null, paid_with: null, last_movement_status: null });
    insertRow(DOCS.waiting, {});
    insertRow(DOCS.other, { paid_amount_minor: 54_321 });
  });

  afterAll(() => {
    cleanUp();
    deleteTempCardMaster(cardId);
    clearAggregationCache();
  });

  const listingRead = (appliedAt: string) => {
    db.prepare(`DELETE FROM ingest_documents WHERE source_ref = ?`).run(LISTING_REF);
    db.prepare(`INSERT INTO ingest_documents (kind, source_ref, payload_sha256, details_json, applied_at) VALUES ('card.unbilled_movements', ?, 'vitest', ?, ?)`).run(
      LISTING_REF,
      JSON.stringify({ cards: [{ account: "vitest", account_id: cardId }] }),
      appliedAt
    );
  };

  it("cuts a failed receipt's row: its code decides, a null code fires no rule", () => {
    expect(familyRules(`grocery-receipt:${DOCS.failed}`, 30, { ...NO_ANSWERS, now: new Date(), fintual: null }).rules?.draft.verdict).toBe("data_fix");
    expect(familyRules(`grocery-receipt:${DOCS.nullCode}`, 30, { ...NO_ANSWERS, now: new Date(), fintual: null }).rules).toBeNull();
    expect(() => familyRules("grocery-receipt:generic/vitest-grocery-none", 30, { ...NO_ANSWERS, now: new Date(), fintual: null })).toThrow(/no row/);
  });

  it("finds the chain's line on the card that bills its merchant, by its exact pesos", () => {
    listingRead("2037-03-20T15:00:00.000Z");
    const r = familyRules(`grocery-receipt:${DOCS.waiting}`, 30, { ...NO_ANSWERS, now: new Date(), fintual: null }).rules;
    expect(r?.draft.verdict).toBe("data_fix");
    expect(r?.draft.summary).toContain("2037-03-13");
  });

  it("reads the card's newest listing: before it caught up the receipt is transient, after it a question", () => {
    // The other merchant's line carries these pesos, so the chain has no line for them.
    listingRead("2037-03-11T15:00:00.000Z");
    const early = familyRules(`grocery-receipt:${DOCS.other}`, 30, { ...NO_ANSWERS, now: new Date(), fintual: null }).rules;
    expect(early?.draft.verdict).toBe("transient");
    expect(early?.draft.expect_by).toBe("2037-03-14");
    expect(early?.draft.evidence.map((e) => e.ref)).toContain(`ingest_documents:card.unbilled_movements|${LISTING_REF}`);
    listingRead("2037-03-20T15:00:00.000Z");
    expect(familyRules(`grocery-receipt:${DOCS.other}`, 30, { ...NO_ANSWERS, now: new Date(), fintual: null }).rules?.draft.questions[0]?.text).toBe(PAID_WITH_THIS_CARD_QUESTION);
  });

  it("leaves a retired card out of a match rule's cards: no card, no rule", () => {
    listingRead("2037-03-11T15:00:00.000Z");
    db.prepare(`UPDATE credit_card_account_config SET nav_retired = 1 WHERE account_id = ?`).run(cardId);
    try {
      expect(familyRules(`grocery-receipt:${DOCS.other}`, 30, { ...NO_ANSWERS, now: new Date(), fintual: null }).rules).toBeNull();
    } finally {
      db.prepare(`UPDATE credit_card_account_config SET nav_retired = 0 WHERE account_id = ?`).run(cardId);
    }
  });
});
