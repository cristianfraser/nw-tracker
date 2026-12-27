import { FLOW_CATEGORY_ROWS_SQL, uniqueCategoryInsert } from "./test/flowFixtures.js";
import { syncExpenseLinksNow } from "./expenseAssignmentWrites.js";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { db } from "./db.js";
import { checkingAccountId } from "./checkingCartolaImport.js";
import { cartolaRowPurchaseKey } from "./bankRowFacts.js";
import { stateListingFactsOfFixtures } from "./test/dailyListingFacts.js";
import { DEPOSITS_CC_EXPENSE_SLUG } from "./ccExpenseCategories.js";
import { buildDepositsReconciliationPayload } from "./flowsDepositsReconciliation.js";
import { deleteDepositLinks, selectDepositLinks } from "./test/flowFixtures.js";

/**
 * Task: a checking outflow the user manually categorized as `deposits` asserts that a matching
 * deposit exists. Under relaxed constraints (same rounded amount, wider date window, asserted
 * lines only) a UNIQUE candidate deposit auto-links; an ambiguous or missing candidate is
 * surfaced as `asserted_unmatched` in the reconciliation payload — never guessed.
 */

const FIXTURE_NOTE = "vitest:manual-deposit-assertion";

let checkingId: number;
let fundId: number;
let depositsCategoryId: number;

const fixtureKeys: string[] = [];

function cartolaNoteFor(occurredOn: string, amountClp: number, description: string, idx: number): string {
  const month = occurredOn.slice(0, 7);
  return (
    `import:cartola|${month}|Agustinas|${description}` +
    `|on:${occurredOn}|amt:${amountClp}|idx:${idx}`
  );
}

/** Insert a checking cartola withdrawal and manually mark it `deposits` (Único). */
function insertAssertedWithdrawal(
  occurredOn: string,
  amountClp: number,
  description: string,
  idx: number
): { movementId: number; purchaseKey: string } {
  const note = cartolaNoteFor(occurredOn, amountClp, description, idx);
  const ins = db
    .prepare(
      `INSERT INTO movements (account_id, amount_minor, currency, occurred_on, note, units_delta)
       VALUES (?, ?, 'clp', ?, ?, NULL)`
    )
    .run(checkingId, amountClp, occurredOn, note);
  stateListingFactsOfFixtures();
  const purchaseKey = cartolaRowPurchaseKey(Number(ins.lastInsertRowid), checkingId, "gastos");
  if (!purchaseKey) throw new Error("fixture purchase key not derivable");
  uniqueCategoryInsert.run(checkingId, purchaseKey, depositsCategoryId);
  fixtureKeys.push(purchaseKey);
  return { movementId: Number(ins.lastInsertRowid), purchaseKey };
}

function insertCartolaWithdrawal(
  occurredOn: string,
  amountClp: number,
  description: string,
  idx: number
): number {
  const note = cartolaNoteFor(occurredOn, amountClp, description, idx);
  const ins = db
    .prepare(
      `INSERT INTO movements (account_id, amount_minor, currency, occurred_on, note, units_delta)
       VALUES (?, ?, 'clp', ?, ?, NULL)`
    )
    .run(checkingId, amountClp, occurredOn, note);
  stateListingFactsOfFixtures();
  const purchaseKey = cartolaRowPurchaseKey(Number(ins.lastInsertRowid), checkingId, "gastos");
  if (purchaseKey) fixtureKeys.push(purchaseKey);
  return Number(ins.lastInsertRowid);
}

function insertFundDeposit(occurredOn: string, amountClp: number): number {
  const ins = db
    .prepare(
      `INSERT INTO movements (account_id, amount_minor, currency, occurred_on, note, units_delta)
       VALUES (?, ?, 'clp', ?, ?, NULL)`
    )
    .run(fundId, amountClp, occurredOn, FIXTURE_NOTE);
  return Number(ins.lastInsertRowid);
}

describe("manual deposits-category assertions", () => {
  beforeAll(() => {
    checkingId = checkingAccountId();
    // The test person's mutual fund (src/demoData/person.ts `testPerson`).
    const fund = db.prepare(`SELECT id FROM accounts WHERE import_key = 'import:panel|kind=fund|key=demo_fondo'`).get() as
      | { id: number }
      | undefined;
    if (!fund) throw new Error("expected the test person's mutual fund account in the test DB");
    fundId = fund.id;
    const cat = db
      .prepare(`SELECT id FROM cc_expense_categories WHERE slug = ?`)
      .get(DEPOSITS_CC_EXPENSE_SLUG) as { id: number } | undefined;
    if (!cat) throw new Error("expected deposits cc_expense_category");
    depositsCategoryId = cat.id;
  });

  afterEach(() => {
    db.prepare(`DELETE FROM movements WHERE note = ?`).run(FIXTURE_NOTE);
    db.prepare(`DELETE FROM movements WHERE note LIKE 'import:cartola|%|idx:997400_'`).run();
    for (const key of fixtureKeys) {
      db.prepare(`DELETE FROM flow_categories WHERE rowid IN (SELECT rid FROM ${FLOW_CATEGORY_ROWS_SQL} WHERE purchase_key = ?)`).run(key);
      deleteDepositLinks("purchase_key = ?", key);
    }
    fixtureKeys.length = 0;
    // Re-sync so no auto link points at deleted movements.
    syncExpenseLinksNow();
  });

  it("auto-links a manually-asserted outflow when a unique candidate deposit exists", () => {
    // 7-day gap + generic description: outside the auto-matcher's 3-day window, so only the
    // manual `deposits` assertion can pair them.
    const depositId = insertFundDeposit("2099-07-10", 2_345_678);
    const { purchaseKey } = insertAssertedWithdrawal(
      "2099-07-03",
      -2_345_678,
      "COMPRA WEB INVERSIONES XYZ SPA",
      9974001
    );

    syncExpenseLinksNow();

    const link = selectDepositLinks("purchase_key = ?", purchaseKey)[0];
    expect(link?.deposit_movement_id).toBe(depositId);
    expect(link?.link_source).toBe("auto");

    const payload = buildDepositsReconciliationPayload("clp");
    const depositRow = payload.rows.find((r) => r.movement_id === depositId);
    expect(depositRow?.status).toBe("linked");

    const assertion = payload.manual_assertions.find((a) => a.purchase_key === purchaseKey);
    expect(assertion?.status).toBe("linked");
    expect(assertion?.deposit_movement_id).toBe(depositId);
    expect(assertion?.candidate_count).toBe(1);
  });

  it("surfaces an ambiguous assertion (two candidate deposits) without guessing", () => {
    const depositA = insertFundDeposit("2099-08-05", 3_111_222);
    const depositB = insertFundDeposit("2099-08-08", 3_111_222);
    const { purchaseKey } = insertAssertedWithdrawal(
      "2099-08-01",
      -3_111_222,
      "COMPRA WEB INVERSIONES XYZ SPA",
      9974002
    );

    syncExpenseLinksNow();

    const link = selectDepositLinks("purchase_key = ?", purchaseKey)[0];
    expect(link).toBeUndefined();

    const payload = buildDepositsReconciliationPayload("clp");
    const assertion = payload.manual_assertions.find((a) => a.purchase_key === purchaseKey);
    expect(assertion?.status).toBe("asserted_unmatched");
    expect(assertion?.candidate_count).toBe(2);
    expect(assertion?.deposit_movement_id).toBeNull();

    for (const movementId of [depositA, depositB]) {
      const row = payload.rows.find((r) => r.movement_id === movementId);
      expect(row?.status).toMatch(/^unlinked_/);
    }
  });

  it("gives one deposit to neither of two asserted outflows", () => {
    const depositId = insertFundDeposit("2099-08-20", 3_222_111);
    const keys = [9974006, 9974007].map((idx) => insertAssertedWithdrawal("2099-08-14", -3_222_111, "COMPRA WEB INVERSIONES XYZ SPA", idx).purchaseKey);
    syncExpenseLinksNow();
    expect(selectDepositLinks("deposit_movement_id = ?", depositId)).toEqual([]);
    const assertions = buildDepositsReconciliationPayload("clp").manual_assertions.filter((a) => keys.includes(a.purchase_key));
    expect(assertions.map((a) => [a.status, a.candidate_count])).toEqual([["asserted_unmatched", 1], ["asserted_unmatched", 1]]);
  });

  it("surfaces an assertion with no candidate as asserted_unmatched (count 0)", () => {
    const { purchaseKey } = insertAssertedWithdrawal(
      "2099-09-02",
      -4_222_333,
      "COMPRA WEB INVERSIONES XYZ SPA",
      9974003
    );

    syncExpenseLinksNow();

    const payload = buildDepositsReconciliationPayload("clp");
    const assertion = payload.manual_assertions.find((a) => a.purchase_key === purchaseKey);
    expect(assertion?.status).toBe("asserted_unmatched");
    expect(assertion?.candidate_count).toBe(0);
  });

  it("never steals a deposit the matcher already paired with its real outflow", () => {
    // Real pairing: Fintual wire matches the fund deposit exactly (same amount, 1-day gap).
    const depositId = insertFundDeposit("2099-10-06", 5_333_444);
    insertCartolaWithdrawal("2099-10-05", -5_333_444, "0768106274 Transf a Fintual", 9974004);
    // Asserted outflow with the same amount a few days later: its only candidate is already taken.
    const { purchaseKey } = insertAssertedWithdrawal(
      "2099-10-08",
      -5_333_444,
      "COMPRA WEB INVERSIONES XYZ SPA",
      9974005
    );

    syncExpenseLinksNow();

    const payload = buildDepositsReconciliationPayload("clp");
    const depositRow = payload.rows.find((r) => r.movement_id === depositId);
    expect(depositRow?.status).toBe("linked");

    const assertion = payload.manual_assertions.find((a) => a.purchase_key === purchaseKey);
    expect(assertion?.status).toBe("asserted_unmatched");
    expect(assertion?.candidate_count).toBe(0);
    const link = selectDepositLinks("purchase_key = ?", purchaseKey)[0];
    expect(link).toBeUndefined();
  });
});
