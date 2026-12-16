import { minorAmountSql } from "./moneySql.js";
import { FLOW_CATEGORY_ROWS_SQL } from "./test/flowFixtures.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "./db.js";
import type { CardListingLine } from "nw-tracker-contracts";
import { firstCuotaBillingMonth } from "./ccCuotaPurchaseKinds.js";
import { applyListing, balanceRow, listing, listingCard, listingLine } from "./test/cardListingPayloads.js";
import { feedMirrorCurrencies } from "./ccFeedMirror.js";
import { flowArrival, recordCardLineFlowFirstSeen } from "./flows/flowFirstSeen.js";
import { ccInstallmentsDbApiPayload, ccLedgerMonthEndIso } from "./ccInstallmentLedgerDb.js";
import {
  buildBillingDetailByMonth,
  buildFacturaciones,
  pendingCuotaPurchaseLines,
} from "./ccBillingViews.js";
import { ccInstallmentDebtDailyFrame } from "./ccInstallmentDebtDaily.js";
import { creditCardInstallmentsResponse } from "./creditCardInstallments.js";
import { convertStatementLineToInstallmentPurchase, setStatementLineCuotas } from "./ccInstallmentManual.js";
import { buildFlowsExpenseLines } from "./flowsExpenses.js";
import { clearAggregationCache } from "./cacheRegistry.js";
import { replaceExpenseLinePieces } from "./expenseLinePieces.js";
import { buildCcExpenseLines } from "./flowsExpenses.js";
import { recomputeCcBillingMonthBalances } from "./ccBillingMonthBalancesRecompute.js";
import { resolveCcExpensePurchaseKey } from "./ccExpenseCategories.js";
import { webPasteLineDedupeKey, type CcListingLine } from "./ccWebPasteParse.js";
import { toMinorIn } from "./displayUnits.js";
import { listOpenBucketLines, tagFeedCuotaPurchaseLines } from "./ccFeedCuotaPurchases.js";

describe("feed cuota purchase rules", () => {
  it("bills cuota comercio at the close after the purchase cycle, precio contado at its own", () => {
    expect(firstCuotaBillingMonth("santander", "cuota_comercio", "2026-09")).toBe("2026-10");
    expect(firstCuotaBillingMonth("santander", "cuota_comercio", "2026-12")).toBe("2027-01");
    expect(firstCuotaBillingMonth("santander", "precio_contado", "2026-09")).toBe("2026-09");
    expect(firstCuotaBillingMonth("bci", "cuota_comercio", "2026-09")).toBe("2026-09");
  });
});

const LAST4 = "9922";
const BANK_ACCOUNT = "800099990022";
const CARD_GROUP = "santander";

/** Cuota annotations as a feeder sends them (decoding the bank's types is ingest's to test). */
const COMERCIO_3: CardListingLine["cuota_purchase"] = {
  first_cuota_bills: "next_cycle",
  cuota_count: 3,
  count_source: "stamp_tax",
  stamp_tax_clp: 79,
};
const COMERCIO_UNKNOWN: CardListingLine["cuota_purchase"] = {
  first_cuota_bills: "next_cycle",
  cuota_count: null,
  count_source: null,
  stamp_tax_clp: null,
};
const CONTADO_UNKNOWN: CardListingLine["cuota_purchase"] = {
  first_cuota_bills: "purchase_cycle",
  cuota_count: null,
  count_source: null,
  stamp_tax_clp: null,
};

/** The Municipalidad (known count), its stamp tax, Fullneumático (unknown) and a plain purchase. */
function septemberLines(): CardListingLine[] {
  return [
    listingLine("2026-08-27", "MUNICIPALIDAD DE MAIPU", 29_990, { cuota: COMERCIO_3 }),
    listingLine("2026-08-27", "MUNICIPALIDAD DE MAIPU", 79),
    listingLine("2026-09-05", "FULLNEUMATICO QUILIN", 189_990, { cuota: CONTADO_UNKNOWN }),
    listingLine("2026-09-03", "SUPERMERCADO VITEST", 10_000),
  ];
}

describe("feed cuota purchases, type-aware nudge and the feed mirror", () => {
  let accountId = 0;
  let tmpDir = "";
  const prevIdentifiers = process.env.NW_TRACKER_ORGANIZE_IDENTIFIERS;

  function insertStatement(opts: {
    source: string;
    date: string;
    from?: string | null;
    to?: string | null;
    currency: "clp" | "usd";
    monto?: number | null;
    nextFrom?: string | null;
    nextTo?: string | null;
  }): number {
    return Number(
      db
        .prepare(
          `INSERT INTO cc_statements (
             account_id, card_group, source_pdf, statement_date, period_from, period_to,
             card_last4, layout, currency, monto_facturado_minor, next_period_from, next_period_to
           ) VALUES (?, ?, ?, ?, ?, ?, ?, 'compact', ?, ?, ?, ?)`
        )
        .run(
          accountId,
          CARD_GROUP,
          opts.source,
          opts.date,
          opts.from ?? null,
          opts.to ?? null,
          LAST4,
          opts.currency,
          opts.monto == null ? null : toMinorIn(opts.monto, opts.currency),
          opts.nextFrom ?? null,
          opts.nextTo ?? null
        ).lastInsertRowid
    );
  }

  function webLine(dateIso: string, merchant: string, clp: number): CcListingLine {
    return { transaction_date: dateIso, merchant, currency: "clp", amount: clp, raw_line: merchant };
  }

  /** A bucket line with the key a feed row / paste gives it (clp stored debt-positive). */
  function insertBucketLine(bucketId: number, dateIso: string, merchant: string, clp: number): number {
    const [y, m, d] = dateIso.split("-");
    const key = webPasteLineDedupeKey(CARD_GROUP, webLine(dateIso, merchant, clp));
    return Number(
      db
        .prepare(
          `INSERT INTO cc_statement_lines (
             statement_id, transaction_date, merchant, amount_minor, installment_flag, dedupe_key, parser_row_id, raw_line
           ) VALUES (?, ?, ?, ?, 0, ?, ?, 'vitest')`
        )
        .run(bucketId, `${Number(d)}/${Number(m)}/${y}`, merchant, clp, key, `web:${key}`).lastInsertRowid
    );
  }

  function lineExists(id: number): boolean {
    return db.prepare(`SELECT 1 FROM cc_statement_lines WHERE id = ?`).get(id) !== undefined;
  }

  /**
   * The listing after the 25/08 close; `usd: false` for a listing whose dollar slide carried no
   * SALDO INICIAL row; `bankUsed` adds the session's product summary (the bank's cupo utilizado).
   */
  function feed(
    lines: CardListingLine[],
    opts: { usd?: boolean; bankUsed?: { clp: number; usd: number }; sourceRef?: string } = {}
  ) {
    return applyListing(
      listing(
        [listingCard(BANK_ACCOUNT, lines, { date: "2026-08-25", clp: 3_476_163, usd: opts.usd === false ? null : 556.21 })],
        opts.bankUsed
          ? {
              status: "observed",
              observed_at: "2026-09-20T00:59:40.000Z",
              rows: [
                balanceRow(BANK_ACCOUNT, LAST4, "clp", 12_000_000, opts.bankUsed.clp),
                balanceRow(BANK_ACCOUNT, LAST4, "usd", 12_000, opts.bankUsed.usd),
              ],
            }
          : undefined,
        "2026-09-20T01:00:00.000Z"
      ),
      opts.sourceRef ?? "card-movements-2026-09-20T01-00-00.json"
    );
  }

  /** A dollar bucket line, debt-positive, keyed like a feed row. */
  function insertUsdBucketLine(bucketId: number, dateIso: string, merchant: string, usd: number): number {
    const [y, m, d] = dateIso.split("-");
    const line: CcListingLine = { transaction_date: dateIso, merchant, currency: "usd", amount: usd, raw_line: merchant };
    const key = webPasteLineDedupeKey(CARD_GROUP, line);
    return Number(
      db
        .prepare(
          `INSERT INTO cc_statement_lines (
             statement_id, transaction_date, merchant, currency, amount_minor, installment_flag, dedupe_key, parser_row_id, raw_line
           ) VALUES (?, ?, ?, 'usd', ?, 0, ?, ?, 'vitest')`
        )
        .run(bucketId, `${Number(d)}/${Number(m)}/${y}`, merchant, toMinorIn(usd, "usd"), key, `web:${key}`).lastInsertRowid
    );
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-09-20T15:00:00Z")); // mid September cycle, before its 24/09 close
    const bucket = db
      .prepare(`SELECT id FROM asset_groups WHERE slug IN ('credit_card', 'credit_cards__credit_card') LIMIT 1`)
      .get() as { id: number };
    const importKey = `credit_card_master|santander|vitest-feed-cuotas-${LAST4}`;
    accountId = Number(
      db
        .prepare(`INSERT INTO accounts (asset_group_id, name, notes, import_key) VALUES (?, 'Vitest · feed cuotas', ?, ?)`)
        .run(bucket.id, importKey, importKey).lastInsertRowid
    );
    db.prepare(
      `INSERT INTO credit_card_account_config (account_id, billing_cycle_start_day, billing_cycle_end_day, card_last4, issuer)
       VALUES (?, 21, 20, ?, 'santander')`
    ).run(accountId, LAST4);
    insertStatement({
      source: "vitest 2026-08-25 clp.pdf",
      date: "25/08/2026",
      from: "23/07/2026",
      to: "25/08/2026",
      currency: "clp",
      monto: 3_476_163,
      nextFrom: "25/08/2026",
      nextTo: "24/09/2026",
    });
    insertStatement({ source: "vitest 2026-08-25 usd.pdf", date: "25/08/2026", from: "23/07/2026", to: "25/08/2026", currency: "usd", monto: 556.21 });
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vitest-feed-cuotas-"));
    const identifiers = path.join(tmpDir, "organize-identifiers.json");
    fs.writeFileSync(identifiers, JSON.stringify({ santander_80_account_to_card_last4: { [BANK_ACCOUNT]: LAST4 } }));
    process.env.NW_TRACKER_ORGANIZE_IDENTIFIERS = identifiers;
  });

  afterEach(() => {
    vi.useRealTimers();
    db.prepare(
      `DELETE FROM cc_installment_payments WHERE purchase_id IN (SELECT id FROM cc_installment_purchases WHERE account_id = ?)`
    ).run(accountId);
    db.prepare(`DELETE FROM cc_installment_purchases WHERE account_id = ?`).run(accountId);
    db.prepare(`DELETE FROM cc_feed_billing_closes WHERE account_id = ?`).run(accountId);
    db.prepare(`DELETE FROM cc_billing_month_metrics WHERE account_id = ?`).run(accountId);
    db.prepare(`DELETE FROM valuations WHERE account_id = ?`).run(accountId);
    db.prepare(`DELETE FROM flow_categories WHERE account_id = ?`).run(accountId);
    db.prepare(`DELETE FROM flow_notes WHERE account_id = ?`).run(accountId);
    db.prepare(`DELETE FROM cc_statements WHERE account_id = ?`).run(accountId);
    db.prepare(`DELETE FROM import_batches WHERE raw_text LIKE ?`).run(`%"account_id":${accountId},%`);
    db.prepare(`DELETE FROM credit_card_account_config WHERE account_id = ?`).run(accountId);
    db.prepare(`DELETE FROM accounts WHERE id = ?`).run(accountId);
    fs.rmSync(tmpDir, { recursive: true, force: true });
    if (prevIdentifiers == null) delete process.env.NW_TRACKER_ORGANIZE_IDENTIFIERS;
    else process.env.NW_TRACKER_ORGANIZE_IDENTIFIERS = prevIdentifiers;
  });

  /** Category slug and origin of the bucket line the feed wrote for this merchant. */
  function storedLine(merchant: string): { origin: string | null; slug: string | null } {
    const line = db
      .prepare(
        `SELECT l.id, l.origin_card_last4 AS origin FROM cc_statement_lines l
         JOIN cc_statements s ON s.id = l.statement_id
         WHERE s.account_id = ? AND l.merchant = ?`
      )
      .get(accountId, merchant) as { id: number; origin: string | null };
    const cat = db
      .prepare(
        `SELECT c.slug FROM ${FLOW_CATEGORY_ROWS_SQL} u
         JOIN cc_expense_categories c ON c.id = u.category_id
         WHERE u.account_id = ? AND u.purchase_key = ?`
      )
      .get(accountId, resolveCcExpensePurchaseKey(line.id)) as
      | { slug: string }
      | undefined;
    return { origin: line.origin, slug: cat?.slug ?? null };
  }

  it("stores a feed line the additional cardholder made under the active additional card, tagged additional_card", () => {
    // Synthetic registry: 4999 is the additional card; the August statement printed it.
    const aug = db
      .prepare(`SELECT id FROM cc_statements WHERE account_id = ? AND currency = 'clp'`)
      .get(accountId) as { id: number };
    db.prepare(
      `INSERT INTO cc_statement_lines (statement_id, transaction_date, merchant, amount_minor, installment_flag, origin_card_last4)
       VALUES (?, '10/08/2026', 'VITEST ADICIONAL AGOSTO', 5000, 0, '4999')`
    ).run(aug.id);

    feed([
      { ...listingLine("2026-09-10", "VITEST ADICIONAL", 20_400), holder: "additional" },
      { ...listingLine("2026-09-10", "VITEST TITULAR", 11_960), holder: "titular" },
      listingLine("2026-09-10", "VITEST PENDIENTE", 7_000),
    ]);

    expect(storedLine("VITEST ADICIONAL")).toEqual({ origin: "4999", slug: "additional_card" });
    expect(storedLine("VITEST TITULAR")).toEqual({ origin: LAST4, slug: null });
    expect(storedLine("VITEST PENDIENTE")).toEqual({ origin: LAST4, slug: null });
  });

  it("refuses an additional line on a card no statement shows an additional card for", () => {
    expect(() => feed([{ ...listingLine("2026-09-10", "VITEST ADICIONAL", 20_400), holder: "additional" }])).toThrow(
      /no statement of this account prints an additional card/
    );
  });

  it("turns known-count cuota purchases into plans, tags the rest, and bills neither in full", () => {
    const sept = insertStatement({ source: "import:web-paste|open|2026-09|clp", date: "20/09/2026", currency: "clp" });
    // Already on file as one-shots (a paste cut the names at 15 characters).
    const municipalidad = insertBucketLine(sept, "2026-08-27", "MUNICIPALIDAD D", 29_990);
    const neumaticos = insertBucketLine(sept, "2026-09-05", "FULLNEUMATICO Q", 189_990);
    const super1 = insertBucketLine(sept, "2026-09-03", "SUPERMERCADO VITEST", 10_000);

    const imported = feed(septemberLines()).accounts[0]!;

    expect(imported.plans_created).toEqual([
      expect.objectContaining({
        merchant: "MUNICIPALIDAD DE MAIPU",
        principal_clp: 29_990,
        cuotas: 3,
        kind: "cuota_comercio",
        first_due_month: "2026-10",
      }),
    ]);
    const plan = db
      .prepare(
        `SELECT p.source, p.first_due_month, f.kind, f.cuotas_source, ${minorAmountSql("f.stamp_tax_minor", "f.stamp_tax_currency")} AS stamp_tax, f.stamp_tax_currency
         FROM cc_installment_purchases p JOIN cc_feed_installment_plans f ON f.purchase_id = p.id
         WHERE p.account_id = ?`
      )
      .get(accountId);
    expect(plan).toEqual({ source: "manual", first_due_month: "2026-10", kind: "cuota_comercio", cuotas_source: "stamp_tax", stamp_tax: 79, stamp_tax_currency: "clp" });
    // The plan is made over the purchase's own line, which stays under it (the movement).
    expect(lineExists(municipalidad)).toBe(true);
    expect(
      db
        .prepare(`SELECT p.id FROM cc_installment_purchases p JOIN cc_statement_lines l ON l.flow_id = p.flow_id WHERE l.id = ?`)
        .all(municipalidad)
    ).toHaveLength(1);
    expect(imported.cuota_lines_tagged).toBe(1);
    expect(
      db.prepare(`SELECT cuota_purchase_kind FROM cc_statement_lines WHERE id = ?`).get(neumaticos)
    ).toEqual({ cuota_purchase_kind: "precio_contado" });
    expect(lineExists(super1)).toBe(true);
    expect(imported.mirror?.removed).toEqual([]);

    recomputeCcBillingMonthBalances(accountId);
    const ledger = ccInstallmentsDbApiPayload(accountId);
    const september = buildFacturaciones(accountId, ledger.months).find((f) => f.billing_month === "2026-09")!;
    // Only the plain purchase and the stamp tax (a charge of the cycle) bill in September: the cuota
    // comercio bills from October, the precio contado's first cuota is unknown until the statement.
    expect(september).toMatchObject({ is_open_month: true, facturado_total: 10_000 + 79 });
    const october = ledger.months.find((m) => m.month === "2026-10");
    expect(october?.breakdown.map((b) => b.label)).toEqual(["MUNICIPALIDAD DE MAIPU"]);
    const detail = buildBillingDetailByMonth(accountId, ledger.months).find((d) => d.billing_month === "2026-09")!;
    expect(detail.cupo_statement).toBe(29_990 + 189_990);
  });

  it("a feed-created plan keeps its line as the purchase's row; the bank's cuotas are not the user's to undo", () => {
    insertStatement({ source: "import:web-paste|open|2026-09|clp", date: "20/09/2026", currency: "clp" });
    const planId = feed(septemberLines()).accounts[0]!.plans_created[0]!.purchase_id;
    const line = (
      db
        .prepare(`SELECT l.id FROM cc_statement_lines l JOIN cc_installment_purchases p ON p.flow_id = l.flow_id WHERE p.id = ? AND l.installment_flag = 0`)
        .get(planId) as { id: number }
    ).id;

    clearAggregationCache();
    const row = buildFlowsExpenseLines([accountId]).find((l) => l.statement_line_id === line)!;
    expect([row.line_role, row.installment_purchase_id, row.installment_source, row.purchase_key]).toEqual([
      "installment_purchase_total",
      planId,
      "feed",
      `installment:${planId}`,
    ]);
    expect([row.can_edit_installment, row.can_make_installment, row.can_delete]).toEqual([false, false, false]);
    expect(() => setStatementLineCuotas(accountId, line, null)).toThrow(/states this purchase is in cuotas/);
    expect(() => setStatementLineCuotas(accountId, line, 6)).toThrow(/states this purchase's cuotas/);

    // The next fetch lists the purchase again: its line is on file under its plan, nothing is added.
    const again = feed(septemberLines(), { sourceRef: "second-fetch.json" }).accounts[0]!;
    expect(again.plans_created).toEqual([]);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM cc_installment_purchases WHERE account_id = ?`).get(accountId)).toEqual({ n: 1 });
    expect(lineExists(line)).toBe(true);
  });

  it("a feed plan over a split line reports the dropped pieces; only a hand-made plan may be deleted", () => {
    const sept = insertStatement({ source: "import:web-paste|open|2026-09|clp", date: "20/09/2026", currency: "clp" });
    const split = insertBucketLine(sept, "2026-08-27", "MUNICIPALIDAD DE MAIPU", 29_990);
    const plain = insertBucketLine(sept, "2026-09-03", "SUPERMERCADO VITEST", 10_000);
    replaceExpenseLinePieces("cc", split, [{ amount: 10_000, category_slug: "supermarket" }]);

    try {
      const created = feed(septemberLines()).accounts[0]!.plans_created;
      expect(created).toHaveLength(1);
      expect(created[0]!.pieces_dropped).toEqual([expect.objectContaining({ line_id: split, plan_id: created[0]!.purchase_id, pieces: [10_000] })]);

      const handMade = convertStatementLineToInstallmentPurchase(accountId, plain, 3).id;
      const canDelete = new Map(ccInstallmentsDbApiPayload(accountId).purchases.map((p) => [p.purchase_db_id, p.can_delete]));
      expect(canDelete.get(created[0]!.purchase_id)).toBe(false); // the bank's feed states it
      expect(canDelete.get(handMade)).toBe(true);
    } finally {
      db.prepare(`DELETE FROM app_messages WHERE title = 'Card line pieces dropped' AND body LIKE '%MUNICIPALIDAD DE MAIPU%'`).run();
    }
  });

  it("carries a cuota purchase of unknown count as installment debt from its date, flat until its plan", () => {
    const sept = insertStatement({ source: "import:web-paste|open|2026-09|clp", date: "20/09/2026", currency: "clp" });
    insertBucketLine(sept, "2026-09-03", "SUPERMERCADO VITEST", 10_000);
    expect(feed(septemberLines()).accounts[0]!.cuota_lines_tagged).toBe(1);
    expect(pendingCuotaPurchaseLines(accountId)).toEqual([
      expect.objectContaining({
        merchant: "FULLNEUMATICO QUILIN",
        purchase_date: "2026-09-05",
        amount: 189_990,
        kind: "precio_contado",
        billing_month: "2026-09",
      }),
    ]);

    // The daily «deuda en cuotas» takes the whole principal on the purchase day, beside the
    // Municipalidad plan (2x.xxx from 27/08), and keeps it after that plan has been paid off.
    const walk = ccInstallmentDebtDailyFrame(accountId, ["2026-08-26", "2026-09-04", "2026-09-05", "2027-06-30"])!;
    expect(walk[0]).toBeNull();
    expect(walk[1]).toBe(29_990);
    expect(walk[2]! - walk[1]!).toBe(189_990);
    expect(walk[3]).toBe(189_990);

    // The monthly chart samples that walk at every month-end; the projected rows hold it flat too,
    // so the balance line never sits under the cuota line.
    const chart = creditCardInstallmentsResponse(accountId).historial_chart ?? [];
    const today = chileCalendarTodayYmd();
    expect(chart.map((p) => p.cupo_en_cuotas)).toEqual(
      ccInstallmentDebtDailyFrame(
        accountId,
        chart.map((p) => (p.month === today.slice(0, 7) ? today : ccLedgerMonthEndIso(p.month)))
      )
    );
    // Past the last pay-by the saldo is what is still owed in cuotas: the tagged purchase.
    expect(chart.at(-1)).toMatchObject({ cupo_en_cuotas: 189_990, balance_total: 189_990 });
    const ledger = ccInstallmentsDbApiPayload(accountId);
    const projected = buildBillingDetailByMonth(accountId, ledger.months).filter((d) => d.projected);
    expect(projected.length).toBeGreaterThan(0);
    const last = projected.reduce((a, b) => (a.billing_month > b.billing_month ? a : b));
    expect(last).toMatchObject({ cupo_statement: 189_990, balance_statement: 189_990 });
  });

  it("asks for the count: the line carries its type, and entering it pins the first cuota by type", () => {
    const sept = insertStatement({ source: "import:web-paste|open|2026-09|clp", date: "20/09/2026", currency: "clp" });
    insertBucketLine(sept, "2026-09-03", "SUPERMERCADO VITEST", 10_000);
    const imported = feed([
      // No same-day stamp tax: the count of this cuota comercio is unknown.
      listingLine("2026-09-10", "TIENDA VITEST", 120_000, { cuota: COMERCIO_UNKNOWN }),
      listingLine("2026-09-03", "SUPERMERCADO VITEST", 10_000),
    ]);
    expect(imported.accounts[0]!.cuota_lines_tagged).toBe(1);
    const pending = pendingCuotaPurchaseLines(accountId);
    expect(pending).toEqual([
      expect.objectContaining({ kind: "cuota_comercio", amount: 120_000, billing_month: "2026-09" }),
    ]);
    expect(creditCardInstallmentsResponse(accountId).pending_cuota_purchases).toEqual(pending);
    const lineId = pending[0]!.statement_line_id;
    expect(buildCcExpenseLines([accountId]).find((l) => l.statement_line_id === lineId)?.cuota_purchase_kind).toBe(
      "cuota_comercio"
    );
    const walkBefore = ccInstallmentDebtDailyFrame(accountId, ["2026-09-09", "2026-09-10", "2026-09-30"]);

    // The card page's «¿cuántas cuotas?» runs the ordinary line → plan conversion.
    const plan = convertStatementLineToInstallmentPurchase(accountId, lineId, 4);
    // Santander bills a cuota comercio's first cuota at the close AFTER its cycle — not the manual
    // guess (the purchase's own cycle, September).
    expect(
      db.prepare(`SELECT first_due_month, cuotas_totales, ${minorAmountSql("total_amount_minor", "currency")} AS total_amount FROM cc_installment_purchases WHERE id = ?`).get(plan.id)
    ).toEqual({ first_due_month: "2026-10", cuotas_totales: 4, total_amount: 120_000 });
    expect(pendingCuotaPurchaseLines(accountId)).toEqual([]);
    // The plan takes the same contract over on the same day: the cuota line does not move.
    expect(ccInstallmentDebtDailyFrame(accountId, ["2026-09-09", "2026-09-10", "2026-09-30"])).toEqual(walkBefore);
  });

  it("never tags a line under a plan: a converted line stays the plan's line", () => {
    const sept = insertStatement({ source: "import:web-paste|open|2026-09|clp", date: "20/09/2026", currency: "clp" });
    const lineId = insertBucketLine(sept, "2026-09-10", "TIENDA PLANLINE VITEST", 88_000);
    const plan = convertStatementLineToInstallmentPurchase(accountId, lineId, 6);
    // The plan states another contract than the feed row: only the line's own flow says it is the plan's.
    db.prepare(`UPDATE cc_installment_purchases SET total_amount_minor = 99_000, purchase_date = '2026-09-12' WHERE id = ?`).run(plan.id);
    expect(listOpenBucketLines(accountId).find((b) => b.id === lineId)?.under_plan).toBe(1);
    const tagged = tagFeedCuotaPurchaseLines(accountId, [
      {
        transaction_date: "2026-09-10",
        merchant: "TIENDA PLANLINE VITEST",
        currency: "clp",
        amount: 88_000,
        raw_line: "vitest",
        cuota_purchase: { kind: "cuota_comercio", cuota_count: null, count_source: null, stamp_tax_clp: null },
      },
    ], () => lineId);
    expect(tagged).toEqual([]);
    expect(
      db.prepare(`SELECT cuota_purchase_kind FROM cc_statement_lines WHERE id = ?`).get(lineId)
    ).toEqual({ cuota_purchase_kind: null });
  });

  it("re-pins a hand-entered plan's first cuota from the feed's type", () => {
    // Entered by hand; the old nudge pinned it to the open month.
    const planId = Number(
      db
        .prepare(
          `INSERT INTO cc_installment_purchases (
             account_id, card_group, canonical_row_id, purchase_date, total_amount_minor, currency, cuotas_totales,
             merchant, description_merged, source, first_due_month
           ) VALUES (?, ?, 'vitest-feed-cuotas-manual', '2026-08-28', 1598924, 'clp', 3, 'EXPRESS PLAZA L', NULL, 'manual', '2026-09')`
        )
        .run(accountId, CARD_GROUP).lastInsertRowid
    );
    const imported = feed(
      [
        listingLine("2026-08-28", "RECAUDACION EX PLAZA LYON", 1_598_924, {
          cuota: { first_cuota_bills: "next_cycle", cuota_count: 3, count_source: "stamp_tax", stamp_tax_clp: 4_221 },
        }),
        listingLine("2026-08-28", "RECAUDACION EX PLAZA LYON", 4_221),
      ],
      { usd: false }
    ).accounts[0]!;
    expect(imported.plans_created).toEqual([]); // a plan already covers it
    expect(imported.first_due_nudges).toEqual([
      expect.objectContaining({ purchase_id: planId, from: "2026-09", to: "2026-10", rule: "feed_type" }),
    ]);
    expect(
      db.prepare(`SELECT first_due_month FROM cc_installment_purchases WHERE id = ?`).get(planId)
    ).toEqual({ first_due_month: "2026-10" });
  });

  it("removes what the bank no longer lists from the current cycle, and nothing else", () => {
    const sept = insertStatement({ source: "import:web-paste|open|2026-09|clp", date: "20/09/2026", currency: "clp" });
    const voided = insertBucketLine(sept, "2026-09-03", "CONVENIO P.A.T.", 29_436); // restated below
    const settled = insertBucketLine(sept, "2026-09-07", "SEG AUTO SANTANDER", 29_436);
    const truncated = insertBucketLine(sept, "2026-09-09", "ALMACENES BILBA", 2_200); // pasted, 15 chars
    // Pending on the 11th, restated by the bank on the 12th: the import writes the 12th, so the
    // 11th is the stale twin.
    const restated = insertBucketLine(sept, "2026-09-11", "PAYU *UBER TRIP", 10_499);
    const payment = insertBucketLine(sept, "2026-09-08", "PAGO", -3_476_163); // planted from a receipt
    const lastCycle = insertBucketLine(sept, "2026-08-20", "OLD CYCLE PURCHASE", 5_000); // before the close
    // The dollar line sits on the month's dollar bucket, which no peso proof reaches.
    const septUsd = insertStatement({ source: "import:web-paste|open|2026-09|usd", date: "20/09/2026", currency: "usd" });
    const usdLine = Number(
      db
        .prepare(
          `INSERT INTO cc_statement_lines (statement_id, transaction_date, merchant, amount_minor, currency, installment_flag, dedupe_key, raw_line)
           VALUES (?, '10/9/2026', 'APPLE.COM/BILL', 1379, 'usd', 0, 'vitest-usd', 'vitest')`
        )
        .run(septUsd).lastInsertRowid
    );

    const imported = feed(
      [
        listingLine("2026-09-07", "SEG AUTO SANTANDER", 29_436),
        listingLine("2026-09-09", "ALMACENES BILBAO", 2_200),
        listingLine("2026-09-12", "PAYU *UBER TRIP", 10_499),
      ],
      // No dollar total: a failed Dólares tab must not read as «every USD purchase vanished».
      { usd: false }
    ).accounts[0]!;
    expect(imported.mirror).toMatchObject({ window_start: "2026-08-25", currencies: ["clp"] });
    // The pending listing another row's line already stands for goes; the purchase the bank
    // re-dated is restated in place (its line kept, on the bank's day).
    expect(imported.mirror!.removed.map((r) => r.id)).toEqual([voided]);
    for (const id of [settled, truncated, payment, lastCycle, usdLine, restated]) {
      expect(lineExists(id)).toBe(true);
    }
    const uber = db
      .prepare(
        `SELECT l.id, l.transaction_date FROM cc_statement_lines l JOIN cc_statements s ON s.id = l.statement_id
         WHERE s.account_id = ? AND l.merchant = 'PAYU *UBER TRIP'`
      )
      .all(accountId);
    expect(uber).toEqual([{ id: restated, transaction_date: "12/09/2026" }]);
    // The 15-character cut is restated under the bank's full name.
    expect(db.prepare(`SELECT merchant FROM cc_statement_lines WHERE id = ?`).get(truncated)).toEqual({ merchant: "ALMACENES BILBAO" });
  });

  it("a purchase the bank lists under another name stays the row the app first saw", () => {
    const sept = insertStatement({ source: "import:web-paste|open|2026-09|clp", date: "20/09/2026", currency: "clp" });
    // Written from the store's receipt under the store's name, the afternoon of the purchase.
    const fromReceipt = insertBucketLine(sept, "2026-09-10", "EXPRESS VITEST, SANTIAGO", 17_616);
    recordCardLineFlowFirstSeen(fromReceipt, "2026-09-10");
    const flowOf = (lineId: number): number =>
      (db.prepare(`SELECT flow_id FROM cc_statement_lines WHERE id = ?`).get(lineId) as { flow_id: number }).flow_id;
    const flow = flowOf(fromReceipt);
    const arrival = flowArrival(flow);
    expect(arrival.kind).toBe("stamped");

    // The bank lists it that evening under the acquirer's legal name.
    const imported = feed([listingLine("2026-09-10", "SUPERMERCADO PLAZA VITEST LTDA.", 17_616)], { usd: false }).accounts[0]!;
    // Restated in place under the bank's name: nothing removed, nothing new.
    expect(imported.mirror!.removed).toEqual([]);
    expect(imported.inserted).toBe(0);
    const lines = db
      .prepare(
        `SELECT l.id, l.merchant, l.flow_id FROM cc_statement_lines l JOIN cc_statements s ON s.id = l.statement_id
         WHERE s.account_id = ? AND ${minorAmountSql("l.amount_minor", "l.currency")} = 17616`
      )
      .all(accountId) as { id: number; merchant: string; flow_id: number }[];
    expect(lines.map((l) => [l.id, l.merchant])).toEqual([[fromReceipt, "SUPERMERCADO PLAZA VITEST LTDA."]]);
    // The bank's line is the receipt's purchase: same flow, same arrival.
    expect(lines[0]!.flow_id).toBe(flow);
    expect(flowArrival(flow)).toEqual(arrival);
  });

  it("carries nothing when two listed rows could be the restated purchase", () => {
    const sept = insertStatement({ source: "import:web-paste|open|2026-09|clp", date: "20/09/2026", currency: "clp" });
    const fromReceipt = insertBucketLine(sept, "2026-09-10", "EXPRESS VITEST, SANTIAGO", 17_616);
    recordCardLineFlowFirstSeen(fromReceipt, "2026-09-10");
    const flow = (db.prepare(`SELECT flow_id FROM cc_statement_lines WHERE id = ?`).get(fromReceipt) as { flow_id: number }).flow_id;
    const imported = feed(
      [
        listingLine("2026-09-12", "SUPERMERCADO PLAZA VITEST LTDA.", 17_616),
        listingLine("2026-09-10", "SUPERMERCADO PLAZA VITEST LTDA.", 17_616),
      ],
      { usd: false }
    ).accounts[0]!;
    expect(imported.mirror!.removed.map((r) => r.id)).toEqual([fromReceipt]);
    const flows = db
      .prepare(
        `SELECT l.flow_id FROM cc_statement_lines l JOIN cc_statements s ON s.id = l.statement_id
         WHERE s.account_id = ? AND ${minorAmountSql("l.amount_minor", "l.currency")} = 17616`
      )
      .all(accountId) as { flow_id: number }[];
    expect(flows).toHaveLength(2);
    expect(flows.map((f) => f.flow_id)).not.toContain(flow);
  });

  it("proves a currency complete by the bank's cupo identity when its SALDO INICIAL row is missing", () => {
    // Pure rule: the dollar slide states no close, but utilizado = close on record + listed rows.
    const closeOnRecord = { saldo_inicial: { clp: 3_476_163, usd: 556.21 } };
    const lines = [
      { currency: "usd" as const, amount: 13.24 },
      { currency: "usd" as const, amount: 13.22 },
      { currency: "usd" as const, amount: -556.21 },
      { currency: "clp" as const, amount: 10_000 },
    ];
    expect(
      feedMirrorCurrencies({ stated: new Set(["clp"]), closeOnRecord, lines, bankUsed: { clp: 9_000_000, usd: 26.46 } })
    ).toEqual({ clp: "saldo_inicial", usd: "cupo_identity" });
    // A cent off, no summary, or no close on record: the row-only rule stays.
    expect(feedMirrorCurrencies({ stated: new Set(["clp"]), closeOnRecord, lines, bankUsed: { usd: 26.47 } })).toEqual({ clp: "saldo_inicial" });
    expect(feedMirrorCurrencies({ stated: new Set(), closeOnRecord, lines, bankUsed: {} })).toEqual({});
    expect(feedMirrorCurrencies({ stated: new Set(), closeOnRecord: null, lines, bankUsed: { usd: 26.46 } })).toEqual({});
    // Pesos: the identity holds only without cuota plans outstanding.
    expect(feedMirrorCurrencies({ stated: new Set(), closeOnRecord, lines, bankUsed: { clp: 3_486_163 } })).toEqual({ clp: "cupo_identity" });
    // Any currency the close and the bank's summary name is judged the same way: euros here.
    const euroClose = { saldo_inicial: { eur: 120.5 } };
    const euroLines = [{ currency: "eur", amount: 9.5 }, { currency: "eur", amount: -120.5 }];
    expect(feedMirrorCurrencies({ stated: new Set(), closeOnRecord: euroClose, lines: euroLines, bankUsed: { eur: 9.5 } })).toEqual({ eur: "cupo_identity" });
    expect(feedMirrorCurrencies({ stated: new Set(["eur"]), closeOnRecord: euroClose, lines: euroLines, bankUsed: {} })).toEqual({ eur: "saldo_inicial" });
    expect(feedMirrorCurrencies({ stated: new Set(), closeOnRecord: euroClose, lines: euroLines, bankUsed: { eur: 9.51 } })).toEqual({});
  });

  it("mirrors the dollar side on the cupo identity when the slide lost its SALDO INICIAL row", () => {
    // The 2026-10-19 case: a pending APPLE row of the 16th restated by the bank on the 17th, the
    // dollar slide listing all its rows but no SALDO INICIAL, the product summary stating the
    // utilizado the listed rows add up to. An earlier night recorded the close with both totals.
    feed([], { sourceRef: "card-movements-vitest-identity-0.json" });
    const sept = insertStatement({ source: "import:web-paste|open|2026-09|usd", date: "20/09/2026", currency: "usd" });
    const stale = insertUsdBucketLine(sept, "2026-09-16", "APPLE.COM/BILL", 13.22);
    const kept = insertUsdBucketLine(sept, "2026-09-12", "APPLE.COM/BILL", 13.28);
    const usdLines = [
      listingLine("2026-09-17", "APPLE.COM/BILL", 13.22, { currency: "usd" }),
      listingLine("2026-09-12", "APPLE.COM/BILL", 13.28, { currency: "usd" }),
      listingLine("2026-09-18", "RENDER.COM", 20.55, { currency: "usd" }),
    ];
    const usdUsed = 556.21 + 13.22 + 13.28 + 20.55;

    // Off by a cent: the dollar side is not proved complete; the pending row the bank re-dated is
    // still the same purchase reworded (same shop and amount), restated in place.
    const first = feed(usdLines, { usd: false, bankUsed: { clp: 1, usd: usdUsed + 0.01 }, sourceRef: "card-movements-vitest-identity-1.json" }).accounts[0]!;
    expect(first.mirror).toMatchObject({ currencies: ["clp"], proof: { clp: "saldo_inicial" } });
    expect(first.listing_plan?.restated).toEqual([expect.objectContaining({ line_id: stale, rule: "reworded", date: "2026-09-17" })]);
    expect(lineExists(stale)).toBe(true);

    // To the cent: the dollar side is mirrored; every listed row is a line, nothing is left to remove.
    const second = feed(usdLines, { usd: false, bankUsed: { clp: 1, usd: usdUsed }, sourceRef: "card-movements-vitest-identity-2.json" }).accounts[0]!;
    expect(second.mirror).toMatchObject({
      window_start: "2026-08-25",
      currencies: ["clp", "usd"],
      proof: { clp: "saldo_inicial", usd: "cupo_identity" },
    });
    expect(second.mirror!.removed).toEqual([]);
    expect(lineExists(kept)).toBe(true);
    const restated = db
      .prepare(
        `SELECT l.id, l.transaction_date FROM cc_statement_lines l JOIN cc_statements s ON s.id = l.statement_id
         WHERE s.account_id = ? AND l.merchant = 'APPLE.COM/BILL' AND l.currency = 'usd' AND ${minorAmountSql("l.amount_minor", "l.currency")} = 13.22`
      )
      .all(accountId);
    expect(restated).toEqual([{ id: stale, transaction_date: "17/09/2026" }]);
    db.prepare(`DELETE FROM cc_bank_cupo_captures WHERE source_file LIKE 'card-movements-vitest-identity-%'`).run();
  });

  it("refuses to mirror a feed that lost more rows than voids explain", () => {
    const sept = insertStatement({ source: "import:web-paste|open|2026-09|clp", date: "20/09/2026", currency: "clp" });
    const ids: number[] = [];
    for (let i = 1; i <= 13; i++) ids.push(insertBucketLine(sept, "2026-09-10", `COMERCIO ${i}`, 1_000 + i));
    expect(() => feed([listingLine("2026-09-15", "OTRO COMERCIO", 5_000)], { usd: false })).toThrow(
      /no longer lists 13 open-bucket lines/
    );
    for (const id of ids) expect(lineExists(id)).toBe(true);
  });
});
