/**
 * Two identical purchases (same card, day, merchant and pesos), one or both converted to cuotas: a
 * converted plan knows its purchase by the line on its flow, so the identical purchase beside it
 * stays a plain line (convertible, counted once on the card) and each plan keeps its own row.
 */
import { minorAmountSql } from "./moneySql.js";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { db } from "./db.js";
import { clearAggregationCache } from "./cacheRegistry.js";
import { openWebPasteSourcePdf } from "./ccOpenWebPasteRepair.js";
import { snapshotTables } from "./test/snapshotTables.js";
import { createTempCardMaster, deleteTempCardMaster } from "./test/tempCardMaster.js";
import { buildFlowsExpenseLines } from "./flowsExpenses.js";
import { convertStatementLineToInstallmentPurchase, deleteManualCcInstallmentPurchase } from "./ccInstallmentManual.js";
import { supersededOneShotLineIds } from "./cards/purchases.js";
import { ccOwedByCurrency, owedFrameStream } from "./ccOwedByCurrency.js";
import { pairBucketWithFeed } from "./ccFeedMirror.js";
import { markAnnulledPurchaseManually } from "./ccAnnulledPurchaseManual.js";
import { setStatementLineCuotas } from "./ccInstallmentManual.js";
import { billingMonthContainingPurchase } from "./cards/facturacion.js";
import { assignFlowExpenseLineCategory } from "./expenseAssignmentWrites.js";
import { buildLatestMovements } from "./latestMovements.js";
import { resolveCcExpensePurchaseKey } from "./ccExpenseCategories.js";
import { recordCardLineFlowFirstSeen } from "./flows/flowFirstSeen.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { listStatementLineIdsForPurchaseKey } from "./ccExpenseCategories.js";
import { planOneShotLinesSupersededByInstallmentPurchases } from "./ccCrossImportDedupe.js";
import { replaceStatementLines } from "./cards/lineWrites.js";
import { statementKeysOf } from "./ccInstallmentLedgerMerge.js";
import { parsedStatements, type ParsedRecord } from "./test/parsedStatementRecords.js";
import { setFlowNote } from "./flows/flowNotes.js";

const MERCHANT = "VITEST TWINCONV STORE";
const restoreDerivedCardState = snapshotTables(["valuations", "cc_owed_anchors", "cc_billing_month_metrics"]);
afterAll(() => restoreDerivedCardState());

let accountId = 0;
let bucket = 0;

beforeEach(() => {
  accountId = createTempCardMaster({ issuer: "santander", last4: "6262", key: "vitest-twin-convert" });
  bucket = Number(
    db
      .prepare(
        `INSERT INTO cc_statements (account_id, card_group, source_pdf, statement_date, card_last4, layout, currency)
         VALUES (?, 'santander', ?, '20/05/2026', '6262', 'compact', 'clp')`
      )
      .run(accountId, openWebPasteSourcePdf("2026-05", "clp")).lastInsertRowid
  );
});
afterEach(() => {
  deleteTempCardMaster(accountId);
  db.prepare(`DELETE FROM flows WHERE from_account_id = ? OR to_account_id = ?`).run(accountId, accountId);
  clearAggregationCache();
});

/** A pasted line; two identical purchases differ only in their `#dupN` keys, as a listing writes them. */
function pastedLine(amount: number, dedupeKey: string): number {
  return Number(
    db
      .prepare(
        `INSERT INTO cc_statement_lines (statement_id, transaction_date, merchant, amount_minor, currency, installment_flag, dedupe_key, parser_row_id, raw_line)
         VALUES (?, '05/05/2026', ?, ?, 'clp', 0, ?, ?, 'raw')`
      )
      .run(bucket, MERCHANT, amount, dedupeKey, `web:${dedupeKey}`).lastInsertRowid
  );
}

function convert(lineId: number): number {
  const plan = convertStatementLineToInstallmentPurchase(accountId, lineId, 12).id;
  clearAggregationCache();
  return plan;
}

function rows() {
  return buildFlowsExpenseLines([accountId]).filter((l) => l.source === "cc" && l.account_id === accountId);
}

/** A plan's «Total» rows (its cuota lines are the «Por cuota» view of the same purchase). */
const planRows = (planId: number) =>
  rows().filter((l) => l.installment_purchase_id === planId && l.line_role === "installment_purchase_total");
const lineRow = (lineId: number) => rows().find((l) => l.statement_line_id === lineId);

describe("converting one of two identical purchases to cuotas", () => {
  it("leaves the other a plain line the user can convert, and the plan its own row", () => {
    const big = pastedLine(140_000, "vitest-twinconv-a");
    const bigTwin = pastedLine(140_000, "vitest-twinconv-a#dup1");
    const small = pastedLine(30_000, "vitest-twinconv-b");
    const smallTwin = pastedLine(30_000, "vitest-twinconv-b#dup1");

    const bigPlan = convert(big);
    const smallPlan = convert(small);

    for (const [plan, total] of [
      [bigPlan, 140_000],
      [smallPlan, 30_000],
    ] as const) {
      const own = planRows(plan);
      expect(own).toHaveLength(1);
      expect(own[0]!.line_role).toBe("installment_purchase_total");
      expect(own[0]!.amount_clp).toBe(total);
    }
    for (const twin of [bigTwin, smallTwin]) {
      const row = lineRow(twin);
      expect(row?.line_role).toBe("purchase");
      expect(row?.installment_flag).toBe(0);
      expect(row?.can_make_installment).toBe(true);
    }
    // The card counts each purchase once: the converted lines go for their plans, the twins stay.
    expect([...supersededOneShotLineIds(accountId)].sort((a, b) => a - b)).toEqual([big, small].sort((a, b) => a - b));
    // So does the cupo frame (the glance and the bank cupo check): the twins as lines, the converted
    // purchases only in the plans' remainder.
    const owed = owedFrameStream(ccOwedByCurrency(accountId, chileCalendarTodayYmd()));
    expect(owed.open_cycle_lines).toBe(140_000 + 30_000);
    expect(owed.total).toBe(owed.facturado + owed.installment_remainder + 140_000 + 30_000);
  });

  it("a listing that drops both leaves the converted line to its plan: only the other reads as dropped", () => {
    const converted = pastedLine(140_000, "vitest-twinconv-m");
    const plain = pastedLine(140_000, "vitest-twinconv-m#dup1");
    convert(converted);

    // The feed mirror and the cupo-gap check annul or remove only the lines this returns.
    const { unlisted } = pairBucketWithFeed(accountId, { windowStartIso: "2026-01-01", currencies: new Set(["clp"]), feedLines: [], rowLines: new Map() });
    expect(unlisted.map((l) => l.id)).toEqual([plain]);
  });

  it("annulling a converted line undoes its plan in the same write: the bank voided the purchase", () => {
    const converted = pastedLine(140_000, "vitest-twinconv-x");
    const plan = convert(converted);
    expect(lineRow(converted)?.can_annul).toBe(true);

    markAnnulledPurchaseManually(accountId, converted, "2026-05-10");
    clearAggregationCache();

    expect(db.prepare(`SELECT 1 FROM cc_installment_purchases WHERE id = ?`).get(plan)).toBeUndefined();
    expect(supersededOneShotLineIds(accountId).size).toBe(0);
    // The purchase and its annulment, netting to zero.
    expect(rows().filter((l) => l.annulled != null || l.annulment != null)).toHaveLength(2);
  });

  it("the line is the purchase's row: one cuota control by line, writes land on the plan, the feed shows the line", () => {
    const line = pastedLine(140_000, "vitest-twinconv-row");
    recordCardLineFlowFirstSeen(line); // it arrived today, as a listing's line does

    const plan = setStatementLineCuotas(accountId, line, 12)!;
    clearAggregationCache();
    const row = lineRow(line)!;
    expect([row.line_role, row.installment_purchase_id, row.nro_cuota_total, row.purchase_key]).toEqual([
      "installment_purchase_total",
      plan,
      12,
      `installment:${plan}`,
    ]);
    expect([row.can_edit_installment, row.can_make_installment, row.can_delete, row.can_edit_pieces]).toEqual([true, false, false, false]);
    // The feed lists the line, as the plan's row.
    const feed = buildLatestMovements(50).rows.filter((r) => r.kind === "expense" && r.line.account_id === accountId);
    expect(feed.map((r) => (r.kind === "expense" ? r.line.statement_line_id : null))).toEqual([line]);

    expect(setStatementLineCuotas(accountId, line, 6)).toBe(plan);
    clearAggregationCache();
    expect(lineRow(line)?.nro_cuota_total).toBe(6);

    // A category set from the row is the plan's (its flow), never a flow of the line's own key.
    assignFlowExpenseLineCategory({ lineId: line, source: "cc", unique: true, categorySlug: "supermarket" });
    clearAggregationCache();
    expect(lineRow(line)?.category_slug).toBe("supermarket");
    const lineKey = resolveCcExpensePurchaseKey(line);
    expect(db.prepare(`SELECT 1 FROM flows WHERE legacy_key = ?`).get(lineKey)).toBeUndefined();

    // Back to one charge: the plan goes, the line keeps its category.
    expect(setStatementLineCuotas(accountId, line, null)).toBeNull();
    clearAggregationCache();
    expect([lineRow(line)?.line_role, lineRow(line)?.category_slug, lineRow(line)?.can_make_installment]).toEqual([
      "purchase",
      "supermarket",
      true,
    ]);
  });

  it("a charge converts in its statement's currency, on a card that sells in cuotas", () => {
    const dollars = Number(
      db
        .prepare(
          `INSERT INTO cc_statement_lines (statement_id, transaction_date, merchant, amount_minor, currency, installment_flag, dedupe_key, parser_row_id, raw_line)
           VALUES (?, '05/05/2026', ?, 4550, 'usd', 0, 'vitest-twinconv-usd', 'web:vitest-twinconv-usd', 'raw')`
        )
        .run(bucket, MERCHANT).lastInsertRowid
    );
    // A line is in its statement's currency, and converts in it: a dollar line on the peso bucket
    // is a broken store, refused.
    expect(() => setStatementLineCuotas(accountId, dollars, 3)).toThrow(/is in USD, its statement in CLP/);

    // A dollar card that sells in cuotas (the US card): its dollar line converts into a dollar plan,
    // split to the cent by its issuer's rule.
    const usCard = createTempCardMaster({ issuer: "lonestar", last4: "6363", key: "vitest-twin-convert-us" });
    try {
      const statement = Number(
        db
          .prepare(
            `INSERT INTO cc_statements (account_id, card_group, source_pdf, statement_date, card_last4, layout, currency)
             VALUES (?, 'lonestar', ?, '20/05/2026', '6363', 'compact', 'usd')`
          )
          .run(usCard, openWebPasteSourcePdf("2026-05", "usd")).lastInsertRowid
      );
      const line = Number(
        db
          .prepare(
            `INSERT INTO cc_statement_lines (statement_id, transaction_date, merchant, amount_minor, currency, installment_flag, dedupe_key, parser_row_id, raw_line)
             VALUES (?, '05/05/2026', ?, 3000, 'usd', 0, 'vitest-twinconv-us', 'web:vitest-twinconv-us', 'raw')`
          )
          .run(statement, MERCHANT).lastInsertRowid
      );
      const plan = setStatementLineCuotas(usCard, line, 3)!;
      // Its issuer bills cuota 1 at the close after the purchase cycle for every kind
      // (`first_cuota`), so a line the bank did not type is pinned there too.
      const cycle = billingMonthContainingPurchase(usCard, "2026-05-05");
      const [y, m] = cycle.split("-").map(Number) as [number, number];
      const nextCycle = m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, "0")}`;
      expect(db.prepare(`SELECT ${minorAmountSql("total_amount_minor", "currency")} AS total_amount, currency, cuotas_totales, first_due_month FROM cc_installment_purchases WHERE id = ?`).get(plan)).toEqual({
        total_amount: 30,
        currency: "usd",
        cuotas_totales: 3,
        first_due_month: nextCycle,
      });
      expect(() => setStatementLineCuotas(usCard, line, 4)).not.toThrow();
      setStatementLineCuotas(usCard, line, null);
    } finally {
      deleteTempCardMaster(usCard);
      db.prepare(`DELETE FROM flows WHERE from_account_id = ? OR to_account_id = ?`).run(usCard, usCard);
    }
  });

  it("converting the later twin first covers that line, not the earlier one", () => {
    const first = pastedLine(140_000, "vitest-twinconv-c");
    const later = pastedLine(140_000, "vitest-twinconv-c#dup1");

    convert(later);

    expect([...supersededOneShotLineIds(accountId)]).toEqual([later]);
    expect(lineRow(first)?.can_make_installment).toBe(true);
  });

  it("converting both shows two plans, each covering its own line; undo gives one line back", () => {
    const a = pastedLine(140_000, "vitest-twinconv-d");
    const b = pastedLine(140_000, "vitest-twinconv-d#dup1");

    const planA = convert(a);
    const planB = convert(b);

    expect(planRows(planA)).toHaveLength(1);
    expect(planRows(planB)).toHaveLength(1);
    expect([...supersededOneShotLineIds(accountId)].sort((x, y) => x - y)).toEqual([a, b].sort((x, y) => x - y));
    const flowOf = (id: number) =>
      (db.prepare(`SELECT flow_id FROM cc_installment_purchases WHERE id = ?`).get(id) as { flow_id: number }).flow_id;
    expect(flowOf(planA)).not.toBe(flowOf(planB));

    deleteManualCcInstallmentPurchase(accountId, planB);
    clearAggregationCache();

    expect(lineRow(b)?.can_make_installment).toBe(true);
    expect(planRows(planA)).toHaveLength(1);
    expect([...supersededOneShotLineIds(accountId)]).toEqual([a]);
  });
});

/**
 * The statement that closes the purchase's cycle: it prints each of `count` identical purchases as
 * its 00/12 row (the principal, with the cuota beside it), the row a hand-made plan pairs with.
 */
function closeStatementBillingTwins(total: number, count: number): void {
  const cuota = Math.round(total / 12);
  const rows: ParsedRecord[] = Array.from({ length: count }, (_, i) => {
    const dup = i === 0 ? "" : `#dup${i}`;
    return {
      card_group: "santander",
      source_pdf: "vitest-twin-convert-2026-05-22.pdf",
      statement_date: "22/05/2026",
      period_from: "23/04/2026",
      period_to: "22/05/2026",
      card_last4: "6262",
      parser_layout: "compact",
      row_id: `vitest-twin-convert-cuota${dup}`,
      canonical_row_id: `vitest-twin-convert-plan${dup}`,
      dedupe_key: `vitest-twin-convert-cuota${dup}`,
      transaction_date: "05/05/26",
      merchant: MERCHANT,
      amount_clp: String(total),
      raw_line: `05/05/26 ${MERCHANT} ${total}`,
      installment_flag: "true",
      nro_cuota_current: "0",
      nro_cuota_total: "12",
      valor_cuota_mensual_clp: String(cuota),
      monto_total_a_pagar_clp: String(total),
    };
  });
  const statements = parsedStatements(rows);
  replaceStatementLines(accountId, statements, { replaceStatementKeys: statementKeysOf(statements) });
  clearAggregationCache();
}

describe("a statement that bills two identical purchases converted to cuotas", () => {
  it("one converted purchase: the statement's plan takes over its flow and key", () => {
    const a = pastedLine(120_000, "vitest-twinconv-one");
    const planA = convert(a);
    setFlowNote(accountId, `installment:${planA}`, "only purchase");

    closeStatementBillingTwins(120_000, 1);

    const plans = db.prepare(`SELECT id, flow_id FROM cc_installment_purchases WHERE account_id = ?`).all(accountId) as { id: number; flow_id: number }[];
    expect(plans).toHaveLength(1);
    expect((db.prepare(`SELECT notes FROM flow_notes WHERE flow_id = ?`).get(plans[0]!.flow_id) as { notes: string }).notes).toBe("only purchase");
  });

  it("keeps them two purchases: two plans, two flows, each with what was filed on it", () => {
    const a = pastedLine(120_000, "vitest-twinconv-s");
    const b = pastedLine(120_000, "vitest-twinconv-s#dup1");
    const planA = convert(a);
    const planB = convert(b);
    setFlowNote(accountId, `installment:${planA}`, "first purchase");
    setFlowNote(accountId, `installment:${planB}`, "second purchase");

    closeStatementBillingTwins(120_000, 2);

    const plans = db
      .prepare(`SELECT id, flow_id, twin_index FROM cc_installment_purchases WHERE account_id = ? ORDER BY twin_index`)
      .all(accountId) as { id: number; flow_id: number; twin_index: number }[];
    expect(plans.map((p) => p.twin_index)).toEqual([0, 1]);
    expect(new Set(plans.map((p) => p.flow_id)).size).toBe(2);
    const notes = plans.map(
      (p) => (db.prepare(`SELECT notes FROM flow_notes WHERE flow_id = ?`).get(p.flow_id) as { notes: string } | undefined)?.notes
    );
    expect(notes.sort()).toEqual(["first purchase", "second purchase"]);
    // Each plan has its own «Total» row, under its own key, and the statement's 00/12 rows are those
    // totals (not counted again beside them).
    const totals = rows().filter((l) => l.line_role === "installment_purchase_total");
    expect(totals).toHaveLength(2);
    expect(new Set(totals.map((t) => t.purchase_key)).size).toBe(2);
    expect(rows().filter((l) => l.line_role === "installment_cuota" && l.nro_cuota_current === 0)).toEqual([]);
    // A twin's statement lines are its own plan's, never its identical twin's (a category filed on
    // one stays on it).
    const paidLines = (planId: number) =>
      (
        db
          .prepare(
            `SELECT DISTINCT l.id FROM cc_statement_lines l JOIN cc_installment_payments pay ON pay.parser_row_id = l.parser_row_id
             WHERE pay.purchase_id = ? ORDER BY l.id`
          )
          .all(planId) as { id: number }[]
      ).map((r) => r.id);
    for (const p of plans) {
      const own = paidLines(p.id);
      expect(own.length).toBeGreaterThan(0);
      expect(listStatementLineIdsForPurchaseKey(own[0]!)).toEqual(own);
    }
    // The statement plans took the purchases over: each converted line was its statement plan's
    // superseded purchase line, folded into that plan (its own flow) and gone; nothing is left over.
    const lineExists = (id: number) => db.prepare(`SELECT 1 FROM cc_statement_lines WHERE id = ?`).get(id) != null;
    expect([a, b].filter(lineExists)).toEqual([]);
    expect(planOneShotLinesSupersededByInstallmentPurchases(accountId, { keepManualPlanLines: false }).deleteLineIds).toEqual([]);
  });
});
