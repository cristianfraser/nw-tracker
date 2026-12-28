/**
 * A one-shot line its cuota plan replaces hands the plan its whole flow (arrival, «Único» category,
 * note, big group), read back through the expense lines the Expenses page shows; a bucket line a
 * plan covers that the supersede step did not take does the same; a genuine twin purchase beside a
 * plan's is not the plan's.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { db } from "./db.js";
import { clearAggregationCache } from "./cacheRegistry.js";
import { openWebPasteSourcePdf } from "./ccOpenWebPasteRepair.js";
import { statementKeysOf } from "./ccInstallmentLedgerMerge.js";
import { parsedStatements, type ParsedRecord } from "./test/parsedStatementRecords.js";
import { snapshotCardDerivedTables } from "./test/snapshotTables.js";
import { createTempCardMaster, deleteTempCardMaster } from "./test/tempCardMaster.js";
import { buildFlowsExpenseLines } from "./flowsExpenses.js";
import { listCcExpenseCategories, resolveCcExpensePurchaseKey } from "./ccExpenseCategories.js";
import { putFlowCategory } from "./flows/flowCategories.js";
import { setFlowNote } from "./flows/flowNotes.js";
import { countPurchasesInBigGroup, createCcExpenseBigGroup, deleteCcExpenseBigGroup, setCcExpensePurchaseBigGroup } from "./ccExpenseBigGroups.js";
import { createManualCcInstallmentPurchase, convertStatementLineToInstallmentPurchase, deleteManualCcInstallmentPurchase } from "./ccInstallmentManual.js";
import { listPlansForLineMatching, oneShotLinesSupersededAmong, oneShotLinesSupersededByPlans } from "./cards/purchases.js";
import { billLinkPurchaseKey, insertBillLink } from "./flows/flowLinks.js";
import { InputError } from "./inputError.js";
import { planOneShotLinesSupersededByInstallmentPurchases, sourceLinesOfPlans } from "./ccCrossImportDedupe.js";
import { replaceStatementLines, type StatementDocumentsImportResult } from "./cards/statementLinePlanApply.js";
import { replaceExpenseLinePieces } from "./expenseLinePieces.js";

const PREFIX = "VITEST PLANFLOW";
const restoreDerivedCardState = snapshotCardDerivedTables();
afterAll(() => restoreDerivedCardState());

let accountId = 0;
let bucket = 0;
let bigGroup = "";
let categories: { id: number; slug: string }[] = [];

beforeEach(() => {
  accountId = createTempCardMaster({ issuer: "santander", last4: "6161", key: "vitest-plan-flow" });
  bucket = Number(
    db
      .prepare(
        `INSERT INTO cc_statements (account_id, card_group, source_pdf, statement_date, card_last4, layout, currency)
         VALUES (?, 'santander', ?, '20/05/2026', '6161', 'compact', 'clp')`
      )
      .run(accountId, openWebPasteSourcePdf("2026-05", "clp")).lastInsertRowid
  );
  bigGroup = createCcExpenseBigGroup(`${PREFIX} trip ${Date.now()}`).slug;
  const all = listCcExpenseCategories() as { id: number; slug: string }[];
  categories = ["supermarket", "hobbies"].map((slug) => all.find((c) => c.slug === slug)!);
  expect(categories).toHaveLength(2);
});
const createdEntries: number[] = [];
afterEach(() => {
  deleteTempCardMaster(accountId);
  // Flows that took a key are retired, not deleted, with their rows: remove them (their notes,
  // stamps and evidence cascade), and what else the tests wrote.
  db.prepare(`DELETE FROM flows WHERE from_account_id = ? OR to_account_id = ?`).run(accountId, accountId);
  for (const id of createdEntries.splice(0)) db.prepare(`DELETE FROM expense_entries WHERE id = ?`).run(id);
  db.prepare(`DELETE FROM app_messages WHERE title = 'Card line pieces dropped' AND body LIKE ?`).run(`%${PREFIX}%`);
  deleteCcExpenseBigGroup(bigGroup);
  clearAggregationCache();
});

function listedLine(merchant: string, day: string, amount: number, tag: string): number {
  return Number(
    db
      .prepare(
        `INSERT INTO cc_statement_lines (statement_id, transaction_date, merchant, amount_minor, currency, installment_flag, dedupe_key, parser_row_id, raw_line)
         VALUES (?, ?, ?, ?, 'clp', 0, ?, ?, 'raw')`
      )
      .run(bucket, day, merchant, amount, `vitest-plan-flow-${tag}`, `web:vitest-plan-flow-${tag}`).lastInsertRowid
  );
}

function stamp(lineId: number, on: string): void {
  const flow = (db.prepare(`SELECT flow_id FROM cc_statement_lines WHERE id = ?`).get(lineId) as { flow_id: number }).flow_id;
  db.prepare(`INSERT INTO flow_first_seen (flow_id, first_seen_on, first_seen_at, first_seen_seq) VALUES (?, ?, NULL, NULL)`).run(flow, on);
}

/** Files a category, a note and a big group on a line, as the Expenses page does (by its key). */
function fileOnLine(lineId: number, categoryId: number, note: string, group: string | null): void {
  const key = resolveCcExpensePurchaseKey(lineId);
  putFlowCategory(accountId, key, categoryId, "replace", "person");
  setFlowNote(accountId, key, note);
  if (group) setCcExpensePurchaseBigGroup({ purchaseKey: key, groupSlug: group });
}

function closeStatementWithPlan(merchant: string, day: string, total: number): StatementDocumentsImportResult {
  const cuota: ParsedRecord = {
    card_group: "santander",
    source_pdf: "vitest-plan-flow-2026-05-22.pdf",
    statement_date: "22/05/2026",
    period_from: "23/04/2026",
    period_to: "22/05/2026",
    card_last4: "6161",
    parser_layout: "compact",
    row_id: "vitest-plan-flow-cuota",
    canonical_row_id: "vitest-plan-flow-cuota-plan",
    dedupe_key: "vitest-plan-flow-cuota",
    transaction_date: day,
    merchant,
    amount_clp: String(total / 6),
    raw_line: `${day} ${merchant} ${total / 6}`,
    installment_flag: "true",
    nro_cuota_current: "1",
    nro_cuota_total: "6",
    valor_cuota_mensual_clp: String(total / 6),
    monto_total_a_pagar_clp: String(total),
  };
  const statements = parsedStatements([cuota]);
  const result = replaceStatementLines(accountId, statements, { replaceStatementKeys: statementKeysOf(statements) });
  clearAggregationCache();
  return result;
}

function planId(merchant: string): number {
  const row = db.prepare(`SELECT id FROM cc_installment_purchases WHERE account_id = ? AND merchant = ?`).get(accountId, merchant) as
    | { id: number }
    | undefined;
  if (!row) throw new Error(`no plan «${merchant}»`);
  return row.id;
}

/** The plan's rows in the expenses payload: its «Total» line and its cuota lines. */
function planRows(id: number) {
  const rows = buildFlowsExpenseLines([accountId]).filter((l) => l.installment_purchase_id === id);
  expect(rows.length).toBeGreaterThan(0);
  return rows;
}

const lineExists = (id: number) => db.prepare(`SELECT 1 FROM cc_statement_lines WHERE id = ?`).get(id) != null;

describe("a one-shot line its cuota plan replaces", () => {
  it("a statement's plan shows the line's category, note and big group, and keeps its arrival", () => {
    const merchant = `${PREFIX} TV SHOP`;
    const line = listedLine(merchant, "05/05/2026", 60_000, "a");
    stamp(line, "2026-05-05");
    fileOnLine(line, categories[0]!.id, "the living-room TV", bigGroup);

    closeStatementWithPlan(merchant, "05/05/26", 60_000);

    expect(lineExists(line)).toBe(false);
    const id = planId(merchant);
    for (const row of planRows(id)) {
      expect(row.category_slug).toBe(categories[0]!.slug);
      expect(row.purchase_notes).toBe("the living-room TV");
      expect(row.big_group_slug).toBe(bigGroup);
    }
    // «Últimos movimientos» reads the plan's row by its flow: it arrived when it was first listed.
    for (const row of planRows(id)) {
      const seen = db.prepare(`SELECT first_seen_on AS d FROM flow_first_seen WHERE flow_id = ?`).get(row.flow_id!) as { d: string } | undefined;
      expect(seen?.d).toBe("2026-05-05");
    }
  });

  it("a hand-entered plan keeps the purchase's listed line as its line; another rendering folds in: the earlier arrival's assignments win", () => {
    const merchant = `${PREFIX} BIKE SHOP`;
    const later = listedLine(merchant, "06/05/2026", 72_000, "b1");
    const earlier = listedLine(`${merchant} 1234`, "06/05/2026", 72_000, "b2");
    stamp(later, "2026-05-08");
    stamp(earlier, "2026-05-06");
    fileOnLine(later, categories[1]!.id, "later note", null);
    fileOnLine(earlier, categories[0]!.id, "earlier note", bigGroup);

    const plan = createManualCcInstallmentPurchase(accountId, { purchase_date: "2026-05-06", total_amount: 72_000, cuotas_totales: 6, merchant });

    // The first listed line stays on file as the plan's line (as a conversion leaves it), never
    // deleted and written again; the other rendering of the purchase folds in and goes.
    expect(lineExists(later)).toBe(true);
    expect(sourceLinesOfPlans(accountId).get(plan.id)).toBe(later);
    expect(lineExists(earlier)).toBe(false);
    for (const row of planRows(plan.id)) {
      expect(row.category_slug).toBe(categories[0]!.slug);
      expect(row.purchase_notes).toBe("earlier note");
      expect(row.big_group_slug).toBe(bigGroup);
    }
  });

  it("a per-line category override becomes the plan's category, once", () => {
    const merchant = `${PREFIX} DESK SHOP`;
    const line = listedLine(merchant, "07/05/2026", 30_000, "c");
    db.prepare(`INSERT INTO cc_expense_line_categories (statement_line_id, category_id) VALUES (?, ?)`).run(line, categories[1]!.id);

    const plan = createManualCcInstallmentPurchase(accountId, { purchase_date: "2026-05-07", total_amount: 30_000, cuotas_totales: 3, merchant });

    for (const row of planRows(plan.id)) expect(row.category_slug).toBe(categories[1]!.slug);
    const n = db
      .prepare(`SELECT COUNT(*) AS n FROM flow_categories c JOIN cc_installment_purchases p ON p.flow_id = c.flow_id WHERE p.id = ?`)
      .get(plan.id) as { n: number };
    expect(n.n).toBe(1);
  });

  it("a hand-entered plan over a line with pieces is refused with an input error; nothing changes", () => {
    const merchant = `${PREFIX} SPLIT SHOP`;
    const line = listedLine(merchant, "08/05/2026", 30_000, "d");
    replaceExpenseLinePieces("cc", line, [{ amount: 10_000, category_slug: categories[0]!.slug }]);
    expect(() =>
      createManualCcInstallmentPurchase(accountId, { purchase_date: "2026-05-08", total_amount: 30_000, cuotas_totales: 3, merchant })
    ).toThrow(InputError);
    expect(lineExists(line)).toBe(true);
    expect(db.prepare(`SELECT 1 FROM cc_installment_purchases WHERE account_id = ? AND merchant = ?`).get(accountId, merchant)).toBeUndefined();
    expect(() => convertStatementLineToInstallmentPurchase(accountId, line, 3)).toThrow(InputError);
  });

  it("a statement import over a line with pieces writes the plan, folds the rest and reports the dropped pieces", () => {
    const merchant = `${PREFIX} PIECE SHOP`;
    const line = listedLine(merchant, "08/05/2026", 30_000, "d2");
    replaceExpenseLinePieces("cc", line, [
      { amount: 10_000, category_slug: categories[0]!.slug },
      { amount: 5_000, category_slug: categories[1]!.slug },
    ]);
    setFlowNote(accountId, resolveCcExpensePurchaseKey(line), "kept note");

    const result = closeStatementWithPlan(merchant, "08/05/26", 30_000);

    expect(lineExists(line)).toBe(false);
    const id = planId(merchant);
    expect(result.pieces_dropped).toEqual([
      expect.objectContaining({ line_id: line, plan_id: id, merchant, transaction_date: "08/05/2026", amount: 30_000, currency: "clp", pieces: [10_000, 5_000] }),
    ]);
    const note = db.prepare(`SELECT body FROM app_messages WHERE kind = 'notification' AND title = 'Card line pieces dropped' AND body LIKE ?`).get(`%${merchant}%`) as
      | { body: string }
      | undefined;
    expect(note?.body).toContain("10000, 5000");
    for (const row of planRows(id)) expect(row.purchase_notes).toBe("kept note");
    const planFlows = planRows(id).map((r) => r.flow_id!);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM flow_parts WHERE flow_id IN (${planFlows.map(() => "?").join(",")})`).get(...planFlows)).toEqual({ n: 0 });
  });

  it("a line converted to cuotas stays, and its plan shows the line's category, note and big group", () => {
    const merchant = `${PREFIX} SOFA SHOP`;
    const line = listedLine(merchant, "09/05/2026", 90_000, "e");
    fileOnLine(line, categories[0]!.id, "the sofa", bigGroup);

    const plan = convertStatementLineToInstallmentPurchase(accountId, line, 3);

    expect(lineExists(line)).toBe(true);
    for (const row of planRows(plan.id)) {
      expect(row.category_slug).toBe(categories[0]!.slug);
      expect(row.purchase_notes).toBe("the sofa");
      expect(row.big_group_slug).toBe(bigGroup);
    }
    // Shown and counted once: the line is its plan's «Total» row (the plan behind it), and the group
    // holds one purchase.
    const lines = buildFlowsExpenseLines([accountId]);
    expect(lines.filter((l) => l.statement_line_id === line).map((l) => [l.line_role, l.installment_purchase_id])).toEqual([
      ["installment_purchase_total", plan.id],
    ]);
    expect(lines.filter((l) => l.purchase_notes === "the sofa").every((l) => l.installment_purchase_id === plan.id)).toBe(true);
    expect(countPurchasesInBigGroup(bigGroup)).toBe(1);
  });

  it("a bill linked to a line converted to cuotas stays linked, to the plan, and back to the line when the plan goes", () => {
    const merchant = `${PREFIX} BOILER SHOP`;
    const line = listedLine(merchant, "11/05/2026", 66_000, "e2");
    const entry = Number(
      db.prepare(`INSERT INTO expense_entries (amount_minor, currency, spent_on, category) VALUES (66000, 'clp', '2026-05-31', 'bills')`).run().lastInsertRowid
    );
    createdEntries.push(entry);
    const lineKey = resolveCcExpensePurchaseKey(line);
    insertBillLink(entry, lineKey, "manual");

    const plan = convertStatementLineToInstallmentPurchase(accountId, line, 3);

    // The converted plan is keyed by its id.
    const total = planRows(plan.id).find((r) => r.line_role === "installment_purchase_total")!;
    expect(total.purchase_key).toBe(`installment:${plan.id}`);
    expect(billLinkPurchaseKey(entry)).toBe(total.purchase_key);

    deleteManualCcInstallmentPurchase(accountId, plan.id);
    expect(billLinkPurchaseKey(entry)).toBe(lineKey);
  });

  it("undoing a conversion while a statement plan of the purchase is on file: the line keeps its flow, the statement plan its own", () => {
    const merchant = `${PREFIX} FRIDGE SHOP`;
    const line = listedLine(merchant, "12/05/2026", 72_000, "e3");
    fileOnLine(line, categories[0]!.id, "the fridge", null);
    const entry = Number(
      db.prepare(`INSERT INTO expense_entries (amount_minor, currency, spent_on, category) VALUES (72000, 'clp', '2026-05-31', 'bills')`).run().lastInsertRowid
    );
    createdEntries.push(entry);
    insertBillLink(entry, resolveCcExpensePurchaseKey(line), "manual");

    const plan = convertStatementLineToInstallmentPurchase(accountId, line, 3);
    // The statement's plan of the same purchase: keyed by its identity, it is not the converted
    // plan's (keyed by its id), so it has a flow of its own.
    db.prepare(
      `INSERT INTO cc_installment_purchases (account_id, card_group, canonical_row_id, purchase_date, total_amount_minor, currency, cuotas_totales, merchant, source)
       VALUES (?, 'santander', 'vitest-plan-flow-twin', '2026-05-12', 72000, 'clp', 3, ?, 'pdf')`
    ).run(accountId, merchant);

    deleteManualCcInstallmentPurchase(accountId, plan.id);

    expect(billLinkPurchaseKey(entry)).toBe(resolveCcExpensePurchaseKey(line));
    const lineFlow = (db.prepare(`SELECT flow_id FROM cc_statement_lines WHERE id = ?`).get(line) as { flow_id: number }).flow_id;
    const keyOf = (f: number) => (db.prepare(`SELECT legacy_key FROM flows WHERE id = ?`).get(f) as { legacy_key: string }).legacy_key;
    expect(keyOf(lineFlow)).not.toBe(keyOf((db.prepare(`SELECT flow_id FROM cc_installment_purchases WHERE canonical_row_id = 'vitest-plan-flow-twin'`).get() as { flow_id: number }).flow_id));
    // The line keeps what was filed on it, on its flow.
    expect(db.prepare(`SELECT category_id FROM flow_categories WHERE flow_id = ?`).get(lineFlow)).toEqual({ category_id: categories[0]!.id });
    expect((db.prepare(`SELECT notes FROM flow_notes WHERE flow_id = ?`).get(lineFlow) as { notes: string }).notes).toBe("the fridge");
  });
});

describe("a statement close writing the plan (its cuota lines on file first)", () => {
  it("a line holding only a per-line override hands it to the plan, and the plan remembers the line it took", () => {
    const merchant = `${PREFIX} CHAIR SHOP`;
    const line = listedLine(merchant, "12/05/2026", 36_000, "h");
    db.prepare(`INSERT INTO cc_expense_line_categories (statement_line_id, category_id) VALUES (?, ?)`).run(line, categories[1]!.id);

    closeStatementWithPlan(merchant, "12/05/26", 36_000);

    expect(lineExists(line)).toBe(false);
    const id = planId(merchant);
    for (const row of planRows(id)) expect(row.category_slug).toBe(categories[1]!.slug);
    const plan = listPlansForLineMatching(accountId).find((p) => p.id === id)!;
    expect(plan.taken_renderings).toEqual([`${merchant}|36000`]);
  });

  it("a bill linked to the line stays linked, to the plan", () => {
    const merchant = `${PREFIX} HEATER SHOP`;
    const line = listedLine(merchant, "13/05/2026", 42_000, "i");
    const entry = Number(
      db.prepare(`INSERT INTO expense_entries (amount_minor, currency, spent_on, category) VALUES (42000, 'clp', '2026-05-31', 'bills')`).run().lastInsertRowid
    );
    createdEntries.push(entry);
    insertBillLink(entry, resolveCcExpensePurchaseKey(line), "manual");

    closeStatementWithPlan(merchant, "13/05/26", 42_000);

    const id = planId(merchant);
    const total = planRows(id).find((r) => r.purchase_key.startsWith("installment-h:"))!;
    expect(billLinkPurchaseKey(entry)).toBe(total.purchase_key);
    expect(listPlansForLineMatching(accountId).find((p) => p.id === id)!.taken_renderings).toEqual([`${merchant}|42000`]);
  });
});

describe("a bucket line a plan covers that the supersede step did not take", () => {
  it("goes at the close and hands the plan what was filed on it", () => {
    const merchant = `${PREFIX} LAMP SHOP`;
    // Two identical listed rows: the supersede step gives the plan one (a second identical row is
    // another charge to it); the statement prints only the plan, so the other is covered by it.
    const first = listedLine(merchant, "10/05/2026", 48_000, "f1");
    const second = listedLine(merchant, "10/05/2026", 48_000, "f2");
    fileOnLine(second, categories[1]!.id, "noted on the second row", bigGroup);

    closeStatementWithPlan(merchant, "10/05/26", 48_000);

    expect(lineExists(first)).toBe(false);
    expect(lineExists(second)).toBe(false);
    for (const row of planRows(planId(merchant))) {
      expect(row.category_slug).toBe(categories[1]!.slug);
      expect(row.purchase_notes).toBe("noted on the second row");
      expect(row.big_group_slug).toBe(bigGroup);
    }
  });
});

describe("a cuota-tagged bucket line the statement's plan prints under another merchant, two days later", () => {
  it("hands that plan its flow at the close: arrival, category, note and big group", () => {
    const listed = `${PREFIX} MP *ELECTRO`;
    const printed = `${PREFIX} ELECTRO HOGAR`;
    const line = listedLine(listed, "05/05/2026", 60_000, "t");
    db.prepare(`UPDATE cc_statement_lines SET cuota_purchase_kind = 'cuota_comercio' WHERE id = ?`).run(line);
    stamp(line, "2026-05-05");
    fileOnLine(line, categories[0]!.id, "the fridge", bigGroup);

    const result = closeStatementWithPlan(printed, "07/05/26", 60_000);

    expect(lineExists(line)).toBe(false);
    expect(result.keep_rows.removed_without_pair).toEqual([]);
    const id = planId(printed);
    for (const row of planRows(id)) {
      expect(row.category_slug).toBe(categories[0]!.slug);
      expect(row.purchase_notes).toBe("the fridge");
      expect(row.big_group_slug).toBe(bigGroup);
      const seen = db.prepare(`SELECT first_seen_on AS d FROM flow_first_seen WHERE flow_id = ?`).get(row.flow_id!) as { d: string } | undefined;
      expect(seen?.d).toBe("2026-05-05");
    }
  });

  it("finds the plan the merge wrote though its canonical row was on file under another name", () => {
    const printed = `${PREFIX} ELECTRO SUR`;
    const onFile = `${PREFIX} ELECTRO ANTES`;
    // The chain's canonical row is on file under another merchant and day: the planner reads the
    // statement's plan as new, the upsert keeps the row's merchant, so it fingerprints otherwise.
    db.prepare(
      `INSERT INTO cc_installment_purchases (account_id, card_group, canonical_row_id, purchase_date, total_amount_minor, currency, cuotas_totales, merchant, source)
       VALUES (?, 'santander', 'vitest-plan-flow-cuota-plan', '2026-04-01', 60000, 'clp', 6, ?, 'pdf')`
    ).run(accountId, onFile);
    const line = listedLine(`${PREFIX} MP *ELECTRO`, "05/05/2026", 60_000, "t2");
    db.prepare(`UPDATE cc_statement_lines SET cuota_purchase_kind = 'cuota_comercio' WHERE id = ?`).run(line);
    fileOnLine(line, categories[0]!.id, "the oven", null);

    const result = closeStatementWithPlan(printed, "07/05/26", 60_000);

    expect(lineExists(line)).toBe(false);
    expect(result.keep_rows.removed_without_pair).toEqual([]);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM cc_installment_purchases WHERE account_id = ?`).get(accountId)).toEqual({ n: 1 });
    for (const row of planRows(planId(onFile))) expect(row.purchase_notes).toBe("the oven");
  });
});

describe("a genuine twin purchase beside a plan's", () => {
  it("a hand-entered plan takes one of two identical lines as its line; the other stays a purchase of its own", () => {
    const merchant = `${PREFIX} TWIN SHOP`;
    const a = listedLine(merchant, "11/05/2026", 20_000, "g1");
    const b = listedLine(merchant, "11/05/2026", 20_000, "g2");

    const plan = createManualCcInstallmentPurchase(accountId, { purchase_date: "2026-05-11", total_amount: 20_000, cuotas_totales: 2, merchant });

    expect(lineExists(a)).toBe(true);
    expect(sourceLinesOfPlans(accountId).get(plan.id)).toBe(a);
    expect(lineExists(b)).toBe(true);
    // A later pass does not hand the plan the twin: the plan has its line. The twin counts in every sum.
    expect(oneShotLinesSupersededByPlans(accountId).get(b)?.id).not.toBe(plan.id);
    expect(planOneShotLinesSupersededByInstallmentPurchases(accountId, { keepManualPlanLines: true }).deleteLineIds).toEqual([]);
  });

  it("the matcher: one line per plan and rendering, in line order; twin plans take one each", () => {
    const plan = (id: number, twin = 0) => ({ id, purchase_date: "2026-05-11", total_amount: 20_000, currency: "clp", cuotas_totales: 2, merchant: "SHOP", twin_index: twin, source: "pdf", cuota_split: { split: "floor_last_absorbs" as const, evidenced: true }, printed_cuotas: [] });
    const line = (id: number, merchant = "SHOP", amount = 20_000) => ({ statement_line_id: id, merchant, purchase_date_iso: "2026-05-11", amount, currency: "clp" });
    const one = oneShotLinesSupersededAmong([line(3), line(2), line(4, "SHOP 1234"), line(5, "SHOP", 10_000)], [plan(1)]);
    expect([...one.keys()].sort()).toEqual([2, 4, 5]);
    const twins = oneShotLinesSupersededAmong([line(2), line(3), line(6)], [plan(1), plan(7, 1)]);
    expect([...twins].map(([l, p]) => [l, p.id])).toEqual([
      [2, 1],
      [3, 7],
    ]);
  });
});

describe("a plan whose cuotas arrive after something was filed on it", () => {
  const merchant = `${PREFIX} CUOTAS`;
  const cuotaStatement = (cuota: 1 | 2) => {
    const close = cuota === 1 ? "22/05/2026" : "22/06/2026";
    const row: ParsedRecord = {
      card_group: "santander",
      source_pdf: `vitest-plan-flow-cuota-${cuota}.pdf`,
      statement_date: close,
      period_from: cuota === 1 ? "23/04/2026" : "23/05/2026",
      period_to: close,
      card_last4: "6161",
      parser_layout: "compact",
      row_id: `vitest-plan-flow-cuota-${cuota}`,
      canonical_row_id: `vitest-plan-flow-cuota-${cuota}`,
      dedupe_key: `vitest-plan-flow-cuota-${cuota}`,
      transaction_date: "05/05/26",
      merchant,
      amount_clp: "60000",
      raw_line: `05/05/26 ${merchant} 0${cuota}/06`,
      installment_flag: "true",
      nro_cuota_current: String(cuota),
      nro_cuota_total: "6",
      valor_cuota_mensual_clp: "10000",
      monto_total_a_pagar_clp: "60000",
    };
    const statements = parsedStatements([row]);
    replaceStatementLines(accountId, statements, { replaceStatementKeys: statementKeysOf(statements) });
    clearAggregationCache();
  };
  const file = () => putFlowCategory(accountId, planRows(planId(merchant))[0]!.purchase_key, categories[0]!.id, "replace", "person");

  it.each([
    ["both before it", [() => cuotaStatement(1), () => cuotaStatement(2), file]],
    ["the second after it", [() => cuotaStatement(1), file, () => cuotaStatement(2)]],
    ["the first after it", [() => cuotaStatement(2), file, () => cuotaStatement(1)]],
  ])("is one flow with all its cuota lines: %s", (_name, steps) => {
    for (const step of steps) step();
    const flows = db
      .prepare(
        `SELECT p.flow_id AS plan, l.flow_id AS line FROM cc_installment_purchases p
         JOIN cc_statement_lines l ON l.merchant = p.merchant JOIN cc_statements s ON s.id = l.statement_id AND s.account_id = p.account_id
         WHERE p.id = ?`
      )
      .all(planId(merchant)) as { plan: number; line: number }[];
    expect(flows).toHaveLength(2);
    for (const f of flows) expect(f.line).toBe(f.plan);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM flows WHERE from_account_id = ?`).get(accountId)).toEqual({ n: 1 });
    for (const row of planRows(planId(merchant))) expect(row.category_slug).toBe(categories[0]!.slug);
  });
});
