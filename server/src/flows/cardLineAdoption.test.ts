import { parsedStatements } from "../test/parsedStatementRecords.js";
import { FLOW_CATEGORY_ROWS_SQL, uniqueCategoryInsert } from "../test/flowFixtures.js";
import { getFlowNote, setFlowNote } from "./flowNotes.js";
import { getFlowCategory } from "./flowCategories.js";
import { billLinkPurchaseKey, insertBillLink } from "./flowLinks.js";
import { rulesFor } from "../test/expenseCategoryRulesFixture.js";
import { vendorRuleKeyCandidates } from "../bankMerchantName.js";
import { vendorCatalogFromEntries } from "../vendorCatalogMatch.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db } from "../db.js";
import { loadCcExpensePurchaseBigGroups, setCcExpensePurchaseBigGroup } from "../ccExpenseBigGroups.js";
import { planCcLineMoves, type CcLineRef } from "./cardLineAdoption.js";
import { applyCardLinePlanDetailed, PLAN_MERGE_REFUSED_TITLE } from "../ccCrossImportDedupe.js";
import { withCardLineSession } from "../cards/lineWriteSession.js";
import {
  getCcExpenseCategoryBySlug,
  resolveMerchantCategorySlug,
} from "../ccExpenseCategories.js";
import { replaceStatementLines } from "../cards/statementLinePlanApply.js";
import { statementKeysOf } from "../ccInstallmentLedgerMerge.js";
import { createRealEstatePlace } from "../flowsRealEstateExpenses.js";
import { VITEST_SANTANDER_CC_MASTER_NOTES } from "../test/vitestDbSeed.js";

/** The statement re-imported as the corpus import runs it (its stored copy restated). */
function importStatement(accountId: number, records: ReturnType<typeof record>[]): void {
  const statements = parsedStatements(records);
  replaceStatementLines(accountId, statements, { replaceStatementKeys: statementKeysOf(statements) });
}

function ref(lineId: number, parserRowId: string | null, identity: string, merchant: string | null = null): CcLineRef {
  return { lineId, accountId: 1, parserRowId, installment: false, identity, merchant };
}

describe("planCcLineMoves", () => {
  it("two spellings of one identity pair by the name as printed, not by order", () => {
    const plan = planCcLineMoves(
      [ref(1, null, "A", "PLAY.EXAMPLE/BILL"), ref(2, null, "A", "PLAY.EXAMPLE BILL")],
      [ref(10, null, "A", "PLAY.EXAMPLE BILL"), ref(11, null, "A", "PLAY.EXAMPLE/BILL")]
    );
    expect(plan.moves.map((m) => [m.from.lineId, m.to.lineId])).toEqual([
      [1, 11],
      [2, 10],
    ]);
  });

  it("a decided pair stands, and only what is left of its identity is paired", () => {
    const olds = [ref(1, null, "A"), ref(2, null, "A")];
    const news = [ref(10, null, "A"), ref(11, null, "A")];
    const pairs = (decided: [number, number][], appeared = news) => {
      const plan = planCcLineMoves(olds, appeared, [], new Map(decided));
      return { moves: plan.moves.map((m) => [m.from.lineId, m.to.lineId]), ambiguous: plan.ambiguous.map((r) => r.lineId) };
    };
    expect(pairs([[1, 11]])).toEqual({ moves: [[1, 11], [2, 10]], ambiguous: [] });
    // Both decided beside a third line of the identity: nothing is left to guess.
    expect(pairs([[1, 11], [2, 10]], [...news, ref(12, null, "A")])).toEqual({ moves: [[1, 11], [2, 10]], ambiguous: [] });
    // Decided onto a line of another identity: out of this group.
    expect(pairs([[1, 99]], [news[0]!])).toEqual({ moves: [[2, 10]], ambiguous: [] });
  });

  it("pairs by parser_row_id first, then by identity", () => {
    const plan = planCcLineMoves(
      [ref(1, "same", "A"), ref(2, "old", "B")],
      [ref(10, "new", "B"), ref(11, "same", "A")]
    );
    expect(plan.moves.map((m) => [m.from.lineId, m.to.lineId, m.by])).toEqual([
      [1, 11, "parser_row_id"],
      [2, 10, "identity"],
    ]);
  });

  it("pairs identical twins in id order and leaves a group whose counts disagree", () => {
    const plan = planCcLineMoves(
      [ref(2, "t2", "T"), ref(1, "t1", "T"), ref(3, "u", "U")],
      [ref(21, "n2", "T"), ref(20, "n1", "T"), ref(30, "x", "U"), ref(31, "y", "U")]
    );
    expect(plan.moves.map((m) => [m.from.lineId, m.to.lineId])).toEqual([
      [1, 20],
      [2, 21],
    ]);
    expect(plan.ambiguous.map((r) => r.lineId)).toEqual([3]);
  });

  it("groups a count mismatch with its appeared lines, and new lines beside kept ones", () => {
    const plan = planCcLineMoves(
      [ref(1, "a", "S")],
      [ref(10, "b", "S"), ref(11, "c", "S"), ref(12, "d", "K")],
      [ref(5, "kept", "K")]
    );
    expect(plan.ambiguousGroups.map((g) => [g.olds.map((r) => r.lineId), g.news.map((r) => r.lineId)])).toEqual([
      [[1], [10, 11]],
    ]);
    expect(plan.besideSurvivors.map((g) => [g.survivors.map((r) => r.lineId), g.news.map((r) => r.lineId)])).toEqual([
      [[5], [12]],
    ]);
  });

  it("falls back to the one surviving line of the identity, else reports it gone", () => {
    const plan = planCcLineMoves([ref(1, "copy", "C"), ref(2, "z", "D")], [], [ref(5, "kept", "C")]);
    expect(plan.moves.map((m) => [m.from.lineId, m.to.lineId, m.by])).toEqual([[1, 5, "survivor"]]);
    expect(plan.gone.map((r) => r.lineId)).toEqual([2]);
  });
});

describe("vendorRuleKeyCandidates", () => {
  const empty = vendorCatalogFromEntries([]);

  it("keys the vendor without the PDF's charge-type column, plus its 15-character cut", () => {
    expect(vendorRuleKeyCandidates("MEGANEUMATICO SOLANA", empty)).toEqual(["MEGANEUMATICO SOLANA", "MEGANEUMATICO S"]);
    expect(vendorRuleKeyCandidates("SEG AUTO SANTANDER COMPRAS P.A.T.", empty)).toEqual([
      "SEG AUTO SANTANDER",
      "SEG AUTO SANTAN",
    ]);
    expect(vendorRuleKeyCandidates("CLINICA EJEMPLO", empty)).toEqual(["CLINICA EJEMPLO"]);
  });

  it("resolves a rule learned on the pasted name for the statement's full name, exact first", () => {
    const rules = rulesFor([
      ["MEGANEUMATICO S", "transportation"],
      ["SEG AUTO SANTANDER", "transportation"],
      ["DL*GOOGLE YOUTUBE", "subscriptions"],
      ["DL*GOOGLE YOUTU", "fun"],
    ]);
    expect(resolveMerchantCategorySlug("MEGANEUMATICO SOLANA", rules)).toBe("transportation");
    expect(resolveMerchantCategorySlug("SEG AUTO SANTANDER COMPRAS P.A.T.", rules)).toBe("transportation");
    expect(resolveMerchantCategorySlug("DL*GOOGLE YOUTUBE", rules)).toBe("subscriptions");
    expect(resolveMerchantCategorySlug("MEGANEUMATICO", rules)).toBeNull();
  });

  it("one rule for every branch of a catalog brand", () => {
    const rules = rulesFor([["JUMBO RANCAGUA", "supermarket"]], [
      { kind: "branch", pattern: "JUMBO", display: "Jumbo", source: "seed" },
    ]);
    expect(resolveMerchantCategorySlug("JUMBO CONCEPCION", rules)).toBe("supermarket");
    expect(resolveMerchantCategorySlug("MERPAGO*JUMBO LA CUMBRE", rules)).toBe("supermarket");
  });
});

function fixtureAccountId(): number {
  const row = db.prepare(`SELECT id FROM accounts WHERE notes = ?`).get(VITEST_SANTANDER_CC_MASTER_NOTES) as
    | { id: number }
    | undefined;
  if (!row) throw new Error("vitest CC fixture master missing (vitestDbSeed)");
  return row.id;
}

const BIG_GROUP = "vitest-rekey-trip";

function record(rowId: string, merchant = "VITEST REKEY MERCHANT", amountClp = 2500) {
  return {
    card_group: "santander",
    source_pdf: "vitest-rekey.pdf",
    statement_date: "20/01/2025",
    period_from: "2024-12-21",
    period_to: "2025-01-20",
    card_last4: "",
    parser_layout: "compact",
    installment_flag: "false",
    amount_clp: String(amountClp),
    merchant,
    transaction_date: "02/01/2025",
    row_id: rowId,
    dedupe_key: `vitest-rekey-${rowId}`,
    raw_line: `02/01/2025 ${merchant} $${amountClp}`,
    description_merged: merchant,
  };
}

function lineIds(accountId: number): Map<string, number> {
  const rows = db
    .prepare(
      `SELECT l.id, l.parser_row_id FROM cc_statement_lines l JOIN cc_statements s ON s.id = l.statement_id WHERE s.account_id = ?`
    )
    .all(accountId) as { id: number; parser_row_id: string }[];
  return new Map(rows.map((r) => [r.parser_row_id, r.id]));
}

function categoryOf(accountId: number, key: string): number | null {
  return (
    (db.prepare(`SELECT category_id FROM ${FLOW_CATEGORY_ROWS_SQL} WHERE account_id = ? AND purchase_key = ?`).get(accountId, key) as
      | { category_id: number }
      | undefined)?.category_id ?? null
  );
}

function setAssignments(accountId: number, key: string, categoryId: number, note: string): void {
  uniqueCategoryInsert.run(
    accountId,
    key,
    categoryId
  );
  setCcExpensePurchaseBigGroup({ purchaseKey: key, groupSlug: BIG_GROUP });
  setFlowNote(accountId, key, note);
}

function noteOf(accountId: number, key: string): string | null {
  return getFlowNote(accountId, key) ?? null;
}

function lineId(accountId: number): number {
  const row = db
    .prepare(
      `SELECT l.id FROM cc_statement_lines l JOIN cc_statements s ON s.id = l.statement_id WHERE s.account_id = ?`
    )
    .get(accountId) as { id: number };
  return row.id;
}

function cleanup(accountId: number): void {
  db.prepare(
    `DELETE FROM flow_parts WHERE flow_id IN (
       SELECT l.flow_id FROM cc_statement_lines l JOIN cc_statements s ON s.id = l.statement_id WHERE s.account_id = ?)`
  ).run(accountId);
  db.prepare(`DELETE FROM cc_statement_lines WHERE statement_id IN (SELECT id FROM cc_statements WHERE account_id = ?)`).run(
    accountId
  );
  db.prepare(`DELETE FROM cc_statements WHERE account_id = ?`).run(accountId);
  db.prepare(`DELETE FROM flow_categories WHERE rowid IN (SELECT rid FROM ${FLOW_CATEGORY_ROWS_SQL} WHERE account_id = ? AND purchase_key LIKE 'line-pr:vitest-rekey-%')`).run(accountId);
  db.prepare(`DELETE FROM flow_notes WHERE flow_id IN (SELECT id FROM flows WHERE legacy_key LIKE 'line-pr:vitest-rekey-%')`).run();
  db.prepare(`DELETE FROM flow_big_groups WHERE flow_id IN (SELECT id FROM flows WHERE legacy_key LIKE 'line-pr:vitest-rekey-%')`).run();
  db.prepare(`DELETE FROM expense_category_rules WHERE vendor LIKE 'VITEST %'`).run();
  db.prepare(`DELETE FROM cc_expense_big_groups WHERE slug = ?`).run(BIG_GROUP);
}

describe("a statement re-import keeps the rows it pairs", () => {
  let accountId = 0;
  beforeAll(() => {
    accountId = fixtureAccountId();
    cleanup(accountId);
    db.prepare(`INSERT INTO cc_expense_big_groups (slug, label) VALUES (?, 'vitest rekey')`).run(BIG_GROUP);
  });
  afterAll(() => cleanup(accountId));

  it("carries category, big group, note and splits onto the re-parsed line", () => {
    importStatement(accountId, [record("vitest-rekey-old")]);
    const oldLine = lineId(accountId);
    const fun = getCcExpenseCategoryBySlug("fun")!;
    const food = getCcExpenseCategoryBySlug("food")!;
    const oldKey = "line-pr:vitest-rekey-old";
    uniqueCategoryInsert.run(
      accountId,
      oldKey,
      fun.id
    );
    setCcExpensePurchaseBigGroup({ purchaseKey: oldKey, groupSlug: BIG_GROUP });
    setFlowNote(accountId, oldKey, "kept");
    db.prepare(
      `INSERT INTO flow_parts (flow_id, seq, category_id, amount_minor)
       VALUES ((SELECT flow_id FROM cc_statement_lines WHERE id = ?), 1, ?, 1500), ((SELECT flow_id FROM cc_statement_lines WHERE id = ?), 2, ?, 1000)`
    ).run(oldLine, fun.id, oldLine, food.id);

    const flowOf = (id: number) => (db.prepare(`SELECT flow_id FROM cc_statement_lines WHERE id = ?`).get(id) as { flow_id: number }).flow_id;
    const assignedFlow = flowOf(oldLine);

    // The parser now renders the same printed row under another id: paired by identity, the row stays.
    importStatement(accountId, [record("vitest-rekey-new")]);
    const newLine = lineId(accountId);
    const newKey = "line-pr:vitest-rekey-new";
    expect(newLine).toBe(oldLine);
    expect(flowOf(newLine)).toBe(assignedFlow);

    expect(getFlowCategory(accountId, newKey)?.category_id).toBe(fun.id);
    expect(loadCcExpensePurchaseBigGroups().get(newKey)).toBe(BIG_GROUP);
    expect(getFlowNote(accountId, newKey)).toBe("kept");
    const oldLeft = db
      .prepare(`SELECT COUNT(*) AS n FROM ${FLOW_CATEGORY_ROWS_SQL} WHERE account_id = ? AND purchase_key = ?`)
      .get(accountId, oldKey) as { n: number };
    expect(oldLeft.n).toBe(0);
    const splits = db
      .prepare(
        `SELECT l.id AS line_id, p.amount_minor AS amount_clp FROM flow_parts p JOIN cc_statement_lines l ON l.flow_id = p.flow_id
         WHERE l.id IN (?, ?) ORDER BY p.seq`
      )
      .all(oldLine, newLine) as { line_id: number; amount_clp: number }[];
    expect(splits).toEqual([
      { line_id: newLine, amount_clp: 1500 },
      { line_id: newLine, amount_clp: 1000 },
    ]);
  });

  it("moves a place bill's link onto the re-parsed line", () => {
    cleanup(accountId);
    db.prepare(`INSERT INTO cc_expense_big_groups (slug, label) VALUES (?, 'vitest rekey')`).run(BIG_GROUP);
    const place = db
      .prepare(
        `SELECT a.id FROM expense_accounts a JOIN expense_groups g ON g.id = a.group_id
         WHERE g.slug = 'real_estate' AND a.slug = 'vitest_rekey_place'`
      )
      .get() as { id: number } | undefined;
    if (!place) createRealEstatePlace({ slug: "vitest_rekey_place", label: "Vitest rekey" });
    const placeId = (
      db.prepare(`SELECT id FROM expense_accounts WHERE slug = 'vitest_rekey_place'`).get() as { id: number }
    ).id;
    const entryId = Number(
      db
        .prepare(
          `INSERT INTO expense_entries (amount_minor, spent_on, category, note, expense_account_id)
           VALUES (2500, '2024-12-31', 'electricidad', 'vitest rekey bill', ?)`
        )
        .run(placeId).lastInsertRowid
    );
    try {
      importStatement(accountId, [record("vitest-rekey-old")]);
      insertBillLink(entryId, "line-pr:vitest-rekey-old", "manual");

      importStatement(accountId, [record("vitest-rekey-new")]);

      expect(billLinkPurchaseKey(entryId)).toBe("line-pr:vitest-rekey-new");
    } finally {
      db.prepare(`DELETE FROM expense_entries WHERE id = ?`).run(entryId);
      db.prepare(`DELETE FROM expense_accounts WHERE id = ?`).run(placeId);
    }
  });

  it("a split re-parse: the first new line is the one old line's row, with its assignments", () => {
    cleanup(accountId);
    db.prepare(`INSERT INTO cc_expense_big_groups (slug, label) VALUES (?, 'vitest rekey')`).run(BIG_GROUP);
    const fun = getCcExpenseCategoryBySlug("fun")!;
    importStatement(accountId, [record("vitest-rekey-one")]);
    const one = lineIds(accountId).get("vitest-rekey-one")!;
    setAssignments(accountId, "line-pr:vitest-rekey-one", fun.id, "trip");

    importStatement(accountId, [record("vitest-rekey-two-a"), record("vitest-rekey-two-b")]);
    const ids = lineIds(accountId);
    expect(ids.get("vitest-rekey-two-a")).toBe(one);
    expect(categoryOf(accountId, "line-pr:vitest-rekey-two-a")).toBe(fun.id);
    expect(noteOf(accountId, "line-pr:vitest-rekey-two-a")).toBe("trip");
    expect(ids.get("vitest-rekey-two-b")).not.toBe(one);
  });

  it("copies the category, not the note, onto a new identical line beside a kept one", () => {
    cleanup(accountId);
    db.prepare(`INSERT INTO cc_expense_big_groups (slug, label) VALUES (?, 'vitest rekey')`).run(BIG_GROUP);
    const fun = getCcExpenseCategoryBySlug("fun")!;
    importStatement(accountId, [record("vitest-rekey-kept")]);
    setAssignments(accountId, "line-pr:vitest-rekey-kept", fun.id, "mine");

    importStatement(accountId, [record("vitest-rekey-kept"), record("vitest-rekey-sibling")]);
    expect([...lineIds(accountId).keys()].sort()).toEqual(["vitest-rekey-kept", "vitest-rekey-sibling"]);
    expect(categoryOf(accountId, "line-pr:vitest-rekey-kept")).toBe(fun.id);
    expect(categoryOf(accountId, "line-pr:vitest-rekey-sibling")).toBe(fun.id);
    expect(noteOf(accountId, "line-pr:vitest-rekey-kept")).toBe("mine");
    expect(noteOf(accountId, "line-pr:vitest-rekey-sibling")).toBeNull();
  });
});

describe("a plan line is never merged onto another plan's flow", () => {
  let accountId = 0;
  const PLAN_REF = "vitest-planmerge";
  const flowOf = (id: number) => (db.prepare(`SELECT flow_id FROM cc_statement_lines WHERE id = ?`).get(id) as { flow_id: number }).flow_id;
  const lineExists = (id: number) => db.prepare(`SELECT 1 FROM cc_statement_lines WHERE id = ?`).get(id) != null;
  const planFlow = (planId: number) => (db.prepare(`SELECT flow_id FROM cc_installment_purchases WHERE id = ?`).get(planId) as { flow_id: number }).flow_id;

  function wipePlans(): void {
    db.prepare(`DELETE FROM cc_installment_purchases WHERE canonical_row_id LIKE ?`).run(`${PLAN_REF}%`);
  }
  function plantPlan(name: string, lineId: number): number {
    return Number(
      db
        .prepare(
          `INSERT INTO cc_installment_purchases
             (account_id, card_group, canonical_row_id, purchase_date, total_amount_minor, currency, cuotas_totales, merchant, source, flow_id)
           VALUES (?, 'santander', ?, '2025-01-02', 60000, 'clp', 6, ?, 'manual', ?)`
        )
        .run(accountId, `${PLAN_REF}-${name}`, `VITEST PLAN ${name}`, flowOf(lineId)).lastInsertRowid
    );
  }
  function threeLines(): { a: number; b: number; c: number } {
    importStatement(accountId, [record("vitest-pm-a", "VITEST PLAN A", 11000), record("vitest-pm-b", "VITEST PLAN B", 12000), record("vitest-pm-c", "VITEST PLAN C", 13000)]);
    const ids = lineIds(accountId);
    return { a: ids.get("vitest-pm-a")!, b: ids.get("vitest-pm-b")!, c: ids.get("vitest-pm-c")! };
  }

  beforeAll(() => {
    accountId = fixtureAccountId();
    wipePlans();
    cleanup(accountId);
  });
  afterAll(() => {
    wipePlans();
    cleanup(accountId);
  });

  it("refuses two plan lines folded into one line: both stay, each plan on its own flow", () => {
    const { a, b, c } = threeLines();
    const planA = plantPlan("a", a);
    const planB = plantPlan("b", b);
    const flowA = flowOf(a);
    const flowB = flowOf(b);
    const result = withCardLineSession(accountId, "vitest plan merge", () =>
      applyCardLinePlanDetailed(accountId, {
        deleteLineIds: [],
        fold: [
          { fromLineId: a, intoLineId: c },
          { fromLineId: b, intoLineId: c },
        ],
      })
    );
    expect(result.deleted).toBe(0);
    expect(result.refused_plan_merges.map((r) => [r.from_line_id, r.to_line_id]).sort()).toEqual([
      [a, c],
      [b, c],
    ]);
    expect(lineExists(a) && lineExists(b) && lineExists(c)).toBe(true);
    expect(planFlow(planA)).toBe(flowA);
    expect(planFlow(planB)).toBe(flowB);
    expect(flowOf(a)).toBe(flowA);
    expect(flowOf(b)).toBe(flowB);
    wipePlans();
    cleanup(accountId);
  });

  it("refuses a fold of a plan line into a line under another plan, and reports it in one notification", () => {
    const { a, b } = threeLines();
    const planA = plantPlan("a", a);
    const planB = plantPlan("b", b);
    const flowA = flowOf(a);
    const before = (db.prepare(`SELECT COUNT(*) AS n FROM app_messages WHERE title = ?`).get(PLAN_MERGE_REFUSED_TITLE) as { n: number }).n;
    const result = withCardLineSession(accountId, "vitest plan merge", () =>
      applyCardLinePlanDetailed(accountId, { deleteLineIds: [], fold: [{ fromLineId: a, intoLineId: b }] })
    );
    expect(result.deleted).toBe(0);
    expect(result.refused_plan_merges).toEqual([expect.objectContaining({ kind: "fold", from_line_id: a, to_line_id: b })]);
    expect(lineExists(a) && lineExists(b)).toBe(true);
    expect(planFlow(planA)).toBe(flowA);
    expect(planFlow(planB)).toBe(flowOf(b));
    const after = (db.prepare(`SELECT COUNT(*) AS n FROM app_messages WHERE title = ?`).get(PLAN_MERGE_REFUSED_TITLE) as { n: number }).n;
    expect(after).toBe(before + 1);
    wipePlans();
    cleanup(accountId);
  });

  it("refuses a fold of a plan line onto another plan", () => {
    const { a, b } = threeLines();
    const planA = plantPlan("a", a);
    const planB = plantPlan("b", b);
    const flowA = flowOf(a);
    const result = withCardLineSession(accountId, "vitest plan merge", () =>
      applyCardLinePlanDetailed(accountId, { deleteLineIds: [a], foldOntoPlans: [{ fromLineId: a, planId: planB }] })
    );
    expect(result.deleted).toBe(0);
    expect(result.refused_plan_merges).toEqual([expect.objectContaining({ kind: "fold_onto_plan", from_line_id: a, to_line_id: null, to_plan_id: planB })]);
    expect(lineExists(a)).toBe(true);
    expect(planFlow(planA)).toBe(flowA);
    expect(planFlow(planB)).toBe(flowOf(b));
    wipePlans();
    cleanup(accountId);
  });

  it("a line whose fold is refused also keeps out of its delete and fold-onto-plan entries", () => {
    const { a, b, c } = threeLines();
    const planA = plantPlan("a", a);
    plantPlan("c", c);
    const flowA = flowOf(a);
    const result = withCardLineSession(accountId, "vitest plan merge", () =>
      applyCardLinePlanDetailed(accountId, {
        deleteLineIds: [a],
        fold: [{ fromLineId: a, intoLineId: c }],
        foldOntoPlans: [{ fromLineId: a, planId: planA }],
      })
    );
    expect(result.deleted).toBe(0);
    expect(result.refused_plan_merges.map((r) => r.kind)).toEqual(["fold"]);
    expect(lineExists(a) && lineExists(b) && lineExists(c)).toBe(true);
    expect(planFlow(planA)).toBe(flowA);
    expect(flowOf(a)).toBe(flowA);
    wipePlans();
    cleanup(accountId);
  });

  it("still folds a line that holds no plan, and a lone plan line, into a bare line", () => {
    const { a, b, c } = threeLines();
    plantPlan("a", a);
    const flowA = flowOf(a);
    const result = withCardLineSession(accountId, "vitest plan merge", () =>
      applyCardLinePlanDetailed(accountId, {
        deleteLineIds: [],
        fold: [
          { fromLineId: a, intoLineId: c },
          { fromLineId: b, intoLineId: c },
        ],
      })
    );
    // Only one folded flow holds a plan and the target holds none: allowed.
    expect(result.refused_plan_merges).toEqual([]);
    expect(result.deleted).toBe(2);
    expect(lineExists(a) || lineExists(b)).toBe(false);
    expect(flowOf(c)).toBeDefined();
    expect(flowA).toBeDefined();
  });
});
