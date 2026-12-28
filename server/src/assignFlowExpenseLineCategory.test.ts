import { stateListingFactsOfFixtures } from "./test/dailyListingFacts.js";
import { deleteDepositLinks, fixtureCardLine, fixtureMovement, insertDepositLink } from "./test/flowFixtures.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db } from "./db.js";
import { ccStatementLineBelongsToCreditCardGroup, resolveCcExpensePurchaseKey } from "./ccExpenseCategories.js";
import { assignFlowExpenseLineCategory, syncExpenseLinksInPieces, syncExpenseLinksNow } from "./expenseAssignmentWrites.js";
import { registerExpenseLinkSync } from "./expenseLinkSync.js";
import { hasGeneralRule } from "./expenseCategoryRules.js";
import { checkingGastosMovementBelongs } from "./flowsCheckingGastos.js";
import { buildFlowsExpensesPayload } from "./flowsExpenses.js";
import { deleteMovements, insertMovement } from "./movementWrites.js";
import { snapshotTables } from "./test/snapshotTables.js";
import { APP_EVIDENCE } from "./flows/movementEvidence.js";

/** One id that is both a checking movement and a card line (two documents, two flows). */
const SHARED_ID = 987_654_321;

describe("assignFlowExpenseLineCategory", () => {
  const cleanups: (() => void)[] = [];
  beforeAll(() => {
    cleanups.push(fixtureMovement(SHARED_ID, -4321, "2021-11-22"), fixtureCardLine(SHARED_ID));
    // A cartola row (its listing facts stated), so the checking reader takes it as a withdrawal.
    db.prepare(`UPDATE movements SET note = ? WHERE id = ?`).run(
      "import:cartola|2021-11|Principal|COMPRA VITEST FIXTURE|on:2021-11-22|amt:-4321|idx:0",
      SHARED_ID
    );
    stateListingFactsOfFixtures();
    expect(checkingGastosMovementBelongs(SHARED_ID).ok).toBe(true);
    expect(ccStatementLineBelongsToCreditCardGroup(SHARED_ID).ok).toBe(true);
  });
  afterAll(() => {
    for (const c of cleanups.reverse()) c();
  });

  it("disambiguates id collision between checking movement and cc statement line", () => {
    const checkingResult = assignFlowExpenseLineCategory({ lineId: SHARED_ID, source: "checking", unique: true });
    expect(checkingResult.purchase_key).toMatch(new RegExp(`^checking-(mv:${SHARED_ID}|cartola:)`));
    expect(checkingResult.merchant_key).not.toBe("VITEST FIXTURE LINE");

    const ccResult = assignFlowExpenseLineCategory({
      lineId: SHARED_ID,
      source: "cc",
      unique: true,
      categorySlug: "supermarket",
    });
    expect(ccResult.purchase_key).not.toMatch(/^checking-/);
    expect(ccResult.merchant_key).toBe("VITEST FIXTURE LINE");

    assignFlowExpenseLineCategory({ lineId: SHARED_ID, source: "checking", unique: false, clearCategory: true });
    assignFlowExpenseLineCategory({ lineId: SHARED_ID, source: "cc", unique: false, clearCategory: true });
  });

  it("throws when source is omitted and both checking and cc rows share the id", () => {
    expect(() => assignFlowExpenseLineCategory({ lineId: SHARED_ID, unique: true })).toThrow(/ambiguous/i);
  });

  it("a checking line shows unique after assign with source checking, the card line with that id does not", () => {
    assignFlowExpenseLineCategory({ lineId: SHARED_ID, source: "checking", unique: true, categorySlug: "deposits" });
    try {
      const payload = buildFlowsExpensesPayload();
      const checkingLine = payload.lines.find((ln) => ln.source === "checking" && ln.statement_line_id === SHARED_ID);
      expect(checkingLine?.category_unique).toBe(true);
      expect(checkingLine?.category_slug).toBe("deposits");

      const cardLine = payload.lines.find((ln) => ln.source === "cc" && ln.statement_line_id === SHARED_ID);
      expect(cardLine).toBeDefined();
      expect(cardLine?.category_unique).not.toBe(true);
    } finally {
      assignFlowExpenseLineCategory({ lineId: SHARED_ID, source: "checking", unique: false, clearCategory: true });
    }
  });

  it("an additional cardholder's line keeps its category as its own and writes no merchant rule", () => {
    const id = SHARED_ID + 1;
    const cleanup = fixtureCardLine(id);
    try {
      // 4999 is the fixture registry's additional card; the statement's own card is another.
      db.prepare(`UPDATE cc_statement_lines SET origin_card_last4 = '4999', merchant = 'VITEST ADDITIONAL MERCHANT' WHERE id = ?`).run(id);
      db.prepare(`UPDATE cc_statements SET card_last4 = '4242' WHERE id = (SELECT statement_id FROM cc_statement_lines WHERE id = ?)`).run(id);
      const r = assignFlowExpenseLineCategory({ lineId: id, source: "cc", unique: false, categorySlug: "food" });
      expect(r.unique).toBe(true);
      expect(hasGeneralRule("VITEST ADDITIONAL MERCHANT")).toBe(false);
    } finally {
      assignFlowExpenseLineCategory({ lineId: id, source: "cc", unique: true, clearCategory: true });
      cleanup();
    }
  });
});

describe("the deposit-link sync of a category change", () => {
  const MOVEMENT_ID = SHARED_ID + 10;
  const LINE_ID = SHARED_ID + 11;
  const LINKED_LINE_ID = SHARED_ID + 12;
  const cleanups: (() => void)[] = [];
  let syncs = 0;

  const linkRows = () =>
    db
      .prepare(`SELECT * FROM flow_links ORDER BY flow_id, portion, piece_seq, kind, counterpart_flow_id, counterpart_entry_id`)
      .all()
      .map((r) => ({ ...(r as Record<string, unknown>), created_at: null }));

  /** Assigns, and answers how many syncs it ran; the links must be the ones a full sync leaves. */
  const syncsOf = (change: Parameters<typeof assignFlowExpenseLineCategory>[0]): number => {
    syncs = 0;
    assignFlowExpenseLineCategory(change);
    const ran = syncs;
    const links = linkRows();
    syncExpenseLinksNow();
    expect(links).toEqual(linkRows());
    return ran;
  };

  beforeAll(() => {
    cleanups.push(fixtureMovement(MOVEMENT_ID, -7654, "2021-11-23"), fixtureCardLine(LINE_ID), fixtureCardLine(LINKED_LINE_ID));
    db.prepare(`UPDATE movements SET note = ? WHERE id = ?`).run(
      "import:cartola|2021-11|Principal|COMPRA VITEST LINK SYNC|on:2021-11-23|amt:-7654|idx:0",
      MOVEMENT_ID
    );
    db.prepare(`UPDATE cc_statement_lines SET merchant = 'VITEST LINK SYNC SHOP' WHERE id = ?`).run(LINE_ID);
    db.prepare(`UPDATE cc_statement_lines SET parser_row_id = 'vitest-link-sync' WHERE id = ?`).run(LINKED_LINE_ID);
    stateListingFactsOfFixtures();
    syncExpenseLinksNow();
    registerExpenseLinkSync(() => {
      syncs += 1;
      syncExpenseLinksNow();
    });
  });
  afterAll(() => {
    registerExpenseLinkSync(syncExpenseLinksNow, syncExpenseLinksInPieces);
    assignFlowExpenseLineCategory({ lineId: LINE_ID, source: "cc", unique: false, clearCategory: true });
    assignFlowExpenseLineCategory({ lineId: MOVEMENT_ID, source: "checking", unique: false, clearCategory: true });
    for (const c of cleanups.reverse()) c();
    syncExpenseLinksNow();
  });

  it("is skipped when the change cannot reach a link", () => {
    expect(syncsOf({ lineId: LINE_ID, source: "cc", unique: true, categorySlug: "food" })).toBe(0);
    expect(syncsOf({ lineId: LINE_ID, source: "cc", unique: false, categorySlug: "food" })).toBe(0);
    expect(syncsOf({ lineId: LINE_ID, source: "cc", unique: false, clearCategory: true })).toBe(0);
    expect(syncsOf({ lineId: MOVEMENT_ID, source: "checking", unique: false, categorySlug: "food" })).toBe(0);
    expect(syncsOf({ lineId: MOVEMENT_ID, source: "checking", unique: false, clearCategory: true })).toBe(0);
    expect(syncsOf({ lineId: MOVEMENT_ID, source: "checking", unique: true, categorySlug: "food" })).toBe(0);
  });

  it("runs when «deposits» comes or goes, by the line or by its vendor's rule", () => {
    expect(syncsOf({ lineId: MOVEMENT_ID, source: "checking", unique: true, categorySlug: "deposits" })).toBe(1);
    expect(syncsOf({ lineId: MOVEMENT_ID, source: "checking", unique: false, clearCategory: true })).toBe(1);
    expect(syncsOf({ lineId: LINE_ID, source: "cc", unique: false, categorySlug: "deposits" })).toBe(1);
    expect(syncsOf({ lineId: LINE_ID, source: "cc", unique: false, categorySlug: "food" })).toBe(1);
  });

  it("runs when a checking line may fall back to its automatic match", () => {
    expect(syncsOf({ lineId: MOVEMENT_ID, source: "checking", unique: true, categorySlug: "no_cuenta" })).toBe(1);
    expect(syncsOf({ lineId: MOVEMENT_ID, source: "checking", unique: false, categorySlug: "food" })).toBe(1);
  });

  it("runs when the line is one a broker's deposit waits for: filed as spending, it leaves the deposit to the others", () => {
    const goal = Number(
      db
        .prepare(`INSERT INTO accounts (asset_group_id, name, created_at, import_key) SELECT id, 'vitest waiting deposit goal', datetime('now'), 'vitest:waiting-deposit-goal' FROM asset_groups WHERE slug = 'brokerage_acciones__spy'`)
        .run().lastInsertRowid
    );
    const deposit = insertMovement({ accountId: goal, occurredOn: "2021-11-23", amount: 7654, currency: "clp", note: "vitest waiting deposit", evidence: APP_EVIDENCE });
    db.prepare(
      `INSERT INTO broker_deposit_mail_claims (message_id, broker, movement_id, unlisted_mail_day, unlisted_window_end) VALUES ('<vitest-waiting-deposit@test>', 'fintual', ?, '2021-11-23', '2021-11-24')`
    ).run(deposit);
    try {
      assignFlowExpenseLineCategory({ lineId: MOVEMENT_ID, source: "checking", unique: false, clearCategory: true });
      expect(syncsOf({ lineId: MOVEMENT_ID, source: "checking", unique: true, categorySlug: "food" })).toBe(1);
      expect(syncsOf({ lineId: MOVEMENT_ID, source: "checking", unique: true, categorySlug: "supermarket" })).toBe(0);
    } finally {
      db.prepare(`DELETE FROM broker_deposit_mail_claims WHERE movement_id = ?`).run(deposit);
      deleteMovements([deposit]);
      db.prepare(`DELETE FROM accounts WHERE id = ?`).run(goal);
      assignFlowExpenseLineCategory({ lineId: MOVEMENT_ID, source: "checking", unique: false, clearCategory: true });
    }
  });

  it("runs on a purchase that has a deposit link", () => {
    const purchaseKey = resolveCcExpensePurchaseKey(LINKED_LINE_ID);
    const accountId = ccStatementLineBelongsToCreditCardGroup(LINKED_LINE_ID).account_id!;
    insertDepositLink({
      account_id: accountId,
      purchase_key: purchaseKey,
      deposit_movement_id: MOVEMENT_ID,
      payment_clp: 1000,
      amortization_clp: 600,
      depto_cuota: "1",
      depto_occurred_on: "2021-11-23",
      link_source: "manual",
    });
    try {
      expect(syncsOf({ lineId: LINKED_LINE_ID, source: "cc", unique: true, categorySlug: "food" })).toBe(1);
      const own = db
        .prepare(`SELECT c.slug FROM cc_expense_line_categories lc JOIN cc_expense_categories c ON c.id = lc.category_id WHERE lc.statement_line_id = ?`)
        .get(LINKED_LINE_ID);
      expect(own).toEqual({ slug: "bills" });
    } finally {
      deleteDepositLinks("purchase_key = ?", purchaseKey);
      assignFlowExpenseLineCategory({ lineId: LINKED_LINE_ID, source: "cc", unique: true, clearCategory: true });
      db.prepare(`DELETE FROM cc_expense_line_categories WHERE statement_line_id = ?`).run(LINKED_LINE_ID);
    }
  });
});

describe("the lines that follow a vendor's rule (`category_vendor`, `category_by_rule`)", () => {
  const restore = snapshotTables(["expense_category_rules", "flow_categories", "cc_expense_line_categories"]);
  afterAll(() => {
    restore();
    syncExpenseLinksNow();
  });

  it("are exactly the ones a general change of one of them moves", () => {
    const key = (l: { source: string; account_id: number; statement_line_id: number; purchase_key: string; line_role: string }) =>
      `${l.source}|${l.account_id}|${l.statement_line_id}|${l.purchase_key}|${l.line_role}`;
    const before = buildFlowsExpensesPayload().lines;
    const vendors = new Set(before.flatMap((l) => (l.category_by_rule && l.category_vendor ? [l.category_vendor] : [])));
    let checked = 0;
    for (const vendor of vendors) {
      const lines = before.filter((l) => l.category_by_rule && l.category_vendor === vendor);
      if (lines.length < 2 || checked === 5) continue;
      const line = lines.find((l) => l.statement_line_id > 0 && l.line_role === "purchase");
      if (!line) continue;
      const to = line.category_slug === "fun" ? "food" : "fun";
      const current = buildFlowsExpensesPayload().lines;
      const slugBefore = new Map(current.map((l) => [key(l), l.category_slug]));
      assignFlowExpenseLineCategory({ lineId: line.statement_line_id, source: line.source as "cc" | "checking", unique: false, categorySlug: to });
      const moved = buildFlowsExpensesPayload().lines.filter((l) => slugBefore.get(key(l)) !== l.category_slug);
      const expected = current.filter((l) => l.category_by_rule && l.category_vendor === vendor && l.category_slug !== to);
      const movedKeys = new Set(moved.map(key));
      expect(expected.filter((l) => !movedKeys.has(key(l))), `vendor ${vendor}`).toEqual([]);
      expect(moved.filter((l) => l.category_vendor !== vendor), `vendor ${vendor}`).toEqual([]);
      expect(moved.every((l) => l.category_slug === to)).toBe(true);
      checked += 1;
    }
    expect(checked).toBeGreaterThan(1);
  });
});
