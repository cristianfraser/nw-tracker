import { minorAmountSql } from "./moneySql.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { aggregationCacheHasForTest, clearAggregationCache } from "./cacheRegistry.js";
import { cacheKeyCcBillingDetail } from "./cacheFamilies.js";
import { billingDetailCacheForAccount } from "./ccBillingDetailCache.js";
import { listCcBillingMonthBalances, normalizedPostCloseLines } from "./ccBillingBalances.js";
import { feedCloseStatementMismatches, recordFeedBillingClose } from "./ccBillingCloses.js";
import { recomputeCcBillingMonthBalances } from "./ccBillingMonthBalancesRecompute.js";
import { buildBillingDetailByMonth, buildBillingDetailByMonthWithOwed, buildFacturaciones, facturadoOtherStreamIn } from "./ccBillingViews.js";
import { recordManualCardPayment } from "./ccManualPayments.js";
import { computeCcTraspasoDeudaPairsForAccount, relinkCcTraspasoDeudaLinksForAccount } from "./ccTraspasoDeudaLinks.js";
import { convertCurrency } from "./rates.js";
import { listPlantedPaymentLines } from "./ccPlantedPayments.js";
import { cardIssuerStatementSchema, type CardIssuerStatementPayload } from "nw-tracker-contracts";
import { applyCardStatementToAccount } from "./cardStatementApply.js";
import { IngestRefusal } from "./ingestReceiver.js";
import { insertLines } from "./cards/lineWrites.js";
import { webPasteLineMatchesStatementLine } from "./ccOpenWebPastePdfReconcile.js";
import { dbLineToReconcileRow } from "./ccStatementImportReconcile.js";
import { listCcStatementLinesForStatement } from "./ccStatementsDb.js";
import { createPanelAccount } from "./createPanelAccount.js";
import { db } from "./db.js";
import { toMinorIn } from "./displayUnits.js";
import { deleteTempCardMaster } from "./test/tempCardMaster.js";
import { cardPaymentMoney, loadCardPaymentTransfers } from "./latestCardPayments.js";

/**
 * Wave 9 `ut-card-currency`: a card that bills in euros only (issuer `euronova`) and a card whose
 * primary statement is in dollars (issuer `lonestar`) go through the same card paths, none of
 * which names a currency: the statement debt frame, what a statement and a slot billed, the stored
 * billing snapshot, the post-close evidence (lines, a payment of the previous facturación, a
 * header payment leg, a financing charge read from its stored kind), a feed-observed close and its
 * cross-check, and a payment entered by hand with its planted line.
 *
 * Wave 9 `ut-card-import-currency`: a traspaso de deuda pairs a cargo on the card's main statement
 * with an abono in another currency, checked against the pair's stored rate of the close; a
 * facturación as the issuer states it (`card.statement`) is written and cross-checked in the
 * card's own currency, its main statement stating the header; a listing's open bucket is a
 * statement in the card's main currency, and its lines are matched and reconciled at their own
 * amount and currency.
 */
type Fixture = {
  label: string;
  issuer: string;
  cardGroup: string;
  currency: string;
  /** Pesos per unit on the debt-frame day of the first facturación and of the second. */
  rateA: number;
  rateB: number;
  rateTable: "eur_daily" | "fx_daily";
  rateColumn: "clp_per_eur" | "clp_per_usd";
  year: number;
};

const FIXTURES: Fixture[] = [
  { label: "a euro card", issuer: "euronova", cardGroup: "EURONOVA", currency: "eur", rateA: 1010, rateB: 1040, rateTable: "eur_daily", rateColumn: "clp_per_eur", year: 2037 },
  { label: "a dollar-primary card", issuer: "lonestar", cardGroup: "A", currency: "usd", rateA: 910, rateB: 940, rateTable: "fx_daily", rateColumn: "clp_per_usd", year: 2038 },
];

/** The change log's newest id: what a write logs from here on is `id > floor`. */
function changeLogFloor(): number {
  return (db.prepare(`SELECT COALESCE(MAX(id), 0) AS id FROM mark_input_changes`).get() as { id: number }).id;
}

function changeLogRows(floor: number, source: string): number {
  return (
    db.prepare(`SELECT COUNT(*) AS n FROM mark_input_changes WHERE id > ? AND source = ?`).get(floor, source) as { n: number }
  ).n;
}

const ddmm = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;

for (const fx of FIXTURES) {
  describe(`${fx.label} through the card paths`, () => {
    const NOTE = `vitest-any-currency-card-${fx.currency}`;
    const y = fx.year;
    const days = {
      closeA: `${y}-03-05`,
      payByA: `${y}-03-30`,
      closeB: `${y}-04-05`,
      payByB: `${y}-04-30`,
      purchaseA: `${y}-02-20`,
      interestA: `${y}-03-04`,
      purchaseB: `${y}-03-10`,
      payment: `${y}-03-20`,
      leg: `${y}-03-25`,
      manual: `${y}-04-12`,
      feedClose: `${y}-05-05`,
    };
    // Debt-frame days (pay-by − 1) of the two facturaciones.
    const rateDays: [string, number][] = [
      [`${y}-01-01`, fx.rateA - 20],
      [`${y}-03-29`, fx.rateA],
      [`${y}-04-29`, fx.rateB],
    ];
    const CARD_KEY = `credit_card_master|${fx.issuer}|${NOTE}`;
    const CASH_SLUG = `vitest_any_currency_card_cash_${fx.currency}`;
    let batchFloor = 0;
    let cardId = 0;
    let cashId = 0;
    let monthA = "";
    let monthB = "";

    /** Everything this fixture files, found by its own keys (also what a failed earlier run left). */
    function removeFixture(): void {
      const card = db.prepare(`SELECT id FROM accounts WHERE import_key = ?`).get(CARD_KEY) as { id: number } | undefined;
      db.prepare(`DELETE FROM movements WHERE note = ?`).run(NOTE);
      if (card) {
        db.prepare(`DELETE FROM movements WHERE to_account_id = ? OR from_account_id = ?`).run(card.id, card.id);
        deleteTempCardMaster(card.id);
      }
      const groups = db.prepare(`SELECT id FROM asset_groups WHERE slug LIKE ?`).all(`%${CASH_SLUG}%`) as { id: number }[];
      for (const g of groups) {
        db.prepare(`DELETE FROM accounts WHERE asset_group_id = ?`).run(g.id);
        db.prepare(`DELETE FROM asset_groups WHERE id = ?`).run(g.id);
      }
      for (const [date] of rateDays) db.prepare(`DELETE FROM ${fx.rateTable} WHERE date = ?`).run(date);
      clearAggregationCache();
    }

    beforeAll(() => {
      removeFixture();
      batchFloor = (db.prepare(`SELECT COALESCE(MAX(id), 0) AS id FROM import_batches`).get() as { id: number }).id;
      const leaf = db
        .prepare(`SELECT id FROM asset_groups WHERE slug LIKE '%__credit_card' OR slug LIKE 'credit_cards__%' LIMIT 1`)
        .get() as { id: number };
      cardId = Number(
        db
          .prepare(`INSERT INTO accounts (asset_group_id, name, notes, import_key) VALUES (?, ?, ?, ?)`)
          .run(leaf.id, `Vitest · any-currency card ${fx.currency}`, NOTE, CARD_KEY).lastInsertRowid
      );
      db.prepare(
        `INSERT INTO credit_card_account_config (account_id, card_last4, billing_cycle_start_day, billing_cycle_end_day, issuer)
         VALUES (?, '4471', 6, 5, ?)`
      ).run(cardId, fx.issuer);
      const cash = createPanelAccount({
        account: {
          account_type: "foreign_cash",
          currency: fx.currency,
          name: `Vitest any-currency card cash ${fx.currency}`,
          bucket_slug: "cash_savings",
          category_slug: CASH_SLUG,
          exclude_from_group_totals: true,
        },
      });
      cashId = cash.account_id;
      // The cash a hand payment will leave from, priced by the cost tracer at the day's stored rate.
      db.prepare(
        `INSERT INTO movements (account_id, amount_minor, currency, occurred_on, note, flow_kind) VALUES (?, ?, ?, ?, ?, 'deposit')`
      ).run(cashId, toMinorIn(500, fx.currency), fx.currency, `${y}-01-05`, NOTE);
      for (const [date, rate] of rateDays) {
        db.prepare(`INSERT OR REPLACE INTO ${fx.rateTable} (date, ${fx.rateColumn}) VALUES (?, ?)`).run(date, rate);
      }
      const statement = (close: string, payBy: string, facturado: number): number =>
        Number(
          db
            .prepare(
              `INSERT INTO cc_statements (account_id, card_group, source_pdf, statement_date, period_to, currency, layout, monto_facturado_minor, pay_by)
               VALUES (?, ?, ?, ?, ?, ?, 'compact', ?, ?)`
            )
            .run(cardId, fx.cardGroup, `${NOTE}-${close}.pdf`, ddmm(close), ddmm(close), fx.currency, toMinorIn(facturado, fx.currency), ddmm(payBy)).lastInsertRowid
        );
      const lineStmt = db.prepare(
        `INSERT INTO cc_statement_lines (statement_id, transaction_date, merchant, amount_minor, currency, installment_flag, kind, dedupe_key)
         VALUES (?, ?, ?, ?, ?, 0, ?, ?)`
      );
      const line = {
        run: (st: number, d: string, m: string, amt: number, cur: string, kind: string, key: string) =>
          lineStmt.run(st, d, m, toMinorIn(amt, cur), cur, kind, key),
      };
      const a = statement(days.closeA, days.payByA, 200);
      line.run(a, ddmm(days.purchaseA), "LIBRERIA VITEST", 190, fx.currency, "card_purchase", `${NOTE}-a-purchase`);
      line.run(a, ddmm(days.interestA), "INTERESES", 10, fx.currency, "financing_charge", `${NOTE}-a-interest`);
      const b = statement(days.closeB, days.payByB, 80);
      line.run(b, ddmm(days.purchaseB), "CAFE VITEST", 80, fx.currency, "card_purchase", `${NOTE}-b-purchase`);
      line.run(b, ddmm(days.payment), "PAGO", -150, fx.currency, "card_payment", `${NOTE}-b-payment`);
      db.prepare(
        `INSERT INTO cc_header_payment_legs (account_id, statement_close_iso, currency, paid_on, amount_minor, source)
         VALUES (?, ?, ?, ?, ?, 'pay_by')`
      ).run(cardId, days.closeB, fx.currency, days.leg, toMinorIn(30, fx.currency));
      clearAggregationCache();
      const rows = buildFacturaciones(cardId, []);
      monthA = rows.find((r) => r.close_date_iso === days.closeA)!.billing_month;
      monthB = rows.find((r) => r.close_date_iso === days.closeB)!.billing_month;
    });

    afterAll(() => {
      removeFixture();
      db.prepare(`DELETE FROM import_batches WHERE id > ? AND kind = 'cc_manual_payment'`).run(batchFloor);
    });

    it("bills each facturación in its currency, with no peso side", () => {
      const rows = buildFacturaciones(cardId, []);
      const a = rows.find((r) => r.billing_month === monthA)!;
      const b = rows.find((r) => r.billing_month === monthB)!;
      // The card's currency is its billing frame: the facturado itself, no other-stream entry.
      expect(a.facturado).toBe(200);
      expect(b.facturado).toBe(80);
      expect(a.facturado_total).toBe(200);
      expect(a.facturado_other_streams).toEqual([]);
      expect(facturadoOtherStreamIn(a, fx.currency)).toBeNull();
    });

    it("keeps a facturación's statement frame in the card's own currency, unconverted", () => {
      const detail = buildBillingDetailByMonth(cardId, []);
      expect(detail.find((r) => r.billing_month === monthA)!.total_facturado).toBe(200);
      expect(detail.find((r) => r.billing_month === monthB)!.total_facturado).toBe(80);
    });

    it("keeps the statement frame's balance in the currency it is owed in", () => {
      const owed = buildBillingDetailByMonthWithOwed(cardId, []).owedByMonth;
      // March's month-end: the 200 billed, the purchase of the next cycle, less the payment and the header leg.
      expect(owed.get(monthA)).toEqual({ [fx.currency]: expect.closeTo(200 + 80 - 150 - 30, 2) });
    });

    it("reads the post-close evidence in its own currency, the frame's: the financing kind, the header leg", () => {
      const lines = normalizedPostCloseLines(cardId);
      const interest = lines.find((l) => l.key.startsWith(`${NOTE}-a-interest|`))!;
      expect(interest).toMatchObject({ currency: fx.currency, amount: 10, frame_value: 10, financing: true });
      expect(lines.find((l) => l.key.startsWith(`${NOTE}-a-purchase|`))!.financing).toBeUndefined();
      // The payment sits on the second statement and paid the first: a frame amount, as it is.
      const payment = lines.find((l) => l.key.startsWith(`${NOTE}-b-payment|`))!;
      expect(payment).toMatchObject({ currency: fx.currency, amount: -150, frame_value: -150 });
      const leg = lines.find((l) => l.key.startsWith("hdr-leg|"))!;
      expect(leg).toMatchObject({ iso: days.leg, currency: fx.currency, amount: -30, frame_value: -30 });
    });

    it("stores the billing snapshot per currency", () => {
      recomputeCcBillingMonthBalances(cardId);
      const rows = listCcBillingMonthBalances(cardId);
      expect(rows.find((r) => r.billing_month === monthA)!.facturado_by_currency[fx.currency]).toBe(200);
      expect(rows.find((r) => r.billing_month === monthB)!.facturado_by_currency[fx.currency]).toBe(80);
    });

    it("rebuilds the billing snapshot without logging a change when nothing moved, and logs a real change", () => {
      recomputeCcBillingMonthBalances(cardId);
      const before = listCcBillingMonthBalances(cardId);
      const floor = changeLogFloor();
      recomputeCcBillingMonthBalances(cardId);
      expect(changeLogRows(floor, "cc_billing_month_metrics")).toBe(0);
      expect(listCcBillingMonthBalances(cardId)).toEqual(before);

      const stmt = db.prepare(`UPDATE cc_statements SET monto_facturado_minor = ? WHERE account_id = ? AND monto_facturado_minor = ?`);
      try {
        stmt.run(toMinorIn(81, fx.currency), cardId, toMinorIn(80, fx.currency));
        clearAggregationCache();
        const floorChanged = changeLogFloor();
        recomputeCcBillingMonthBalances(cardId);
        expect(changeLogRows(floorChanged, "cc_billing_month_metrics")).toBeGreaterThan(0);
        // Only the months that moved are written — the corrected one and the open one, which carries
        // the debt — each naming the card and its date; the month before them is left alone.
        const logged = db
          .prepare(
            `SELECT DISTINCT kind, account_id, raw_date FROM mark_input_changes WHERE id > ? AND source = 'cc_billing_month_metrics'`
          )
          .all(floorChanged) as { kind: string; account_id: number; raw_date: string }[];
        expect(logged.every((r) => r.kind === "mark" && r.account_id === cardId)).toBe(true);
        expect(logged.map((r) => r.raw_date)).toContain(days.closeB);
        expect(logged.map((r) => r.raw_date)).not.toContain(days.closeA);
        expect(listCcBillingMonthBalances(cardId).find((r) => r.billing_month === monthB)!.facturado_by_currency[fx.currency]).toBe(81);
      } finally {
        stmt.run(toMinorIn(80, fx.currency), cardId, toMinorIn(81, fx.currency));
        clearAggregationCache();
        recomputeCcBillingMonthBalances(cardId);
      }
    });

    it("a statement's billed amount logs its card and period, its import fingerprint logs nothing", () => {
      const st = db
        .prepare(`SELECT id, monto_facturado_minor AS billed, import_fingerprint AS fp FROM cc_statements WHERE account_id = ? ORDER BY id LIMIT 1`)
        .get(cardId) as { id: number; billed: number; fp: string | null };
      const setFingerprint = db.prepare(`UPDATE cc_statements SET import_fingerprint = ? WHERE id = ?`);
      const setBilled = db.prepare(`UPDATE cc_statements SET monto_facturado_minor = ? WHERE id = ?`);
      const logged = (floor: number) =>
        db.prepare(`SELECT DISTINCT kind, account_id FROM mark_input_changes WHERE id > ? AND source = 'cc_statements'`).all(floor);
      try {
        let floor = changeLogFloor();
        setFingerprint.run(`${NOTE}-other`, st.id);
        expect(logged(floor)).toEqual([]);
        floor = changeLogFloor();
        setBilled.run(st.billed + 1, st.id);
        expect(logged(floor)).toEqual([{ kind: "mark", account_id: cardId }]);
      } finally {
        setFingerprint.run(st.fp, st.id);
        setBilled.run(st.billed, st.id);
        clearAggregationCache();
      }
    });

    it("an unchanged billing snapshot keeps the caches built before it, inside a card write's transaction too", () => {
      recomputeCcBillingMonthBalances(cardId);
      const key = cacheKeyCcBillingDetail(cardId);
      const built = billingDetailCacheForAccount(cardId);
      const before = listCcBillingMonthBalances(cardId);
      db.transaction(() => recomputeCcBillingMonthBalances(cardId))();
      expect(aggregationCacheHasForTest(key)).toBe(true);
      expect(billingDetailCacheForAccount(cardId)).toBe(built);
      expect(listCcBillingMonthBalances(cardId)).toEqual(before);

      // A snapshot that changes still drops what read it.
      db.prepare(`DELETE FROM cc_billing_month_metrics WHERE account_id = ? AND billing_month = ?`).run(cardId, monthB);
      billingDetailCacheForAccount(cardId);
      db.transaction(() => recomputeCcBillingMonthBalances(cardId))();
      expect(aggregationCacheHasForTest(key)).toBe(false);
      const figures = (rows: readonly { id: number }[]) => rows.map((r) => ({ ...r, id: 0 }));
      expect(figures(listCcBillingMonthBalances(cardId))).toEqual(figures(before));
    });

    it("a repeat sighting of a feed close writes nothing, a currency it adds is still stored", () => {
      recordFeedBillingClose(cardId, { close_iso: days.feedClose, saldo_inicial: { [fx.currency]: 55 }, source_file: "first.json" });
      const floor = changeLogFloor();
      const repeat = recordFeedBillingClose(cardId, { close_iso: days.feedClose, saldo_inicial: { [fx.currency]: 55 }, source_file: "second.json" });
      expect(repeat.status).toBe("seen");
      expect(changeLogRows(floor, "cc_feed_billing_closes")).toBe(0);
      expect(changeLogRows(floor, "cc_feed_billing_close_amounts")).toBe(0);
      // A currency a previous fetch missed is filled in, which is a real write.
      const other = fx.currency === "usd" ? "clp" : "usd";
      const filled = recordFeedBillingClose(cardId, { close_iso: days.feedClose, saldo_inicial: { [fx.currency]: 55, [other]: 7 }, source_file: "third.json" });
      expect(filled.close.saldo_inicial[other]).toBe(7);
      expect(changeLogRows(floor, "cc_feed_billing_close_amounts")).toBeGreaterThan(0);
      db.prepare(`DELETE FROM cc_feed_billing_closes WHERE account_id = ?`).run(cardId);
      clearAggregationCache();
    });

    it("cross-checks a feed-observed close against the statement in the statement's currency", () => {
      recordFeedBillingClose(cardId, { close_iso: days.closeB, saldo_inicial: { [fx.currency]: 80 }, source_file: null });
      expect(feedCloseStatementMismatches(cardId)).toEqual([]);
      expect(() =>
        recordFeedBillingClose(cardId, { close_iso: days.closeB, saldo_inicial: { [fx.currency]: 81 }, source_file: null })
      ).toThrow(new RegExp(`${fx.currency.toUpperCase()} 80 → 81`));
      db.prepare(`DELETE FROM cc_feed_billing_closes WHERE account_id = ?`).run(cardId);
    });

    it("closes a month provisionally on the feed's figure in that currency", () => {
      recordFeedBillingClose(cardId, { close_iso: days.feedClose, saldo_inicial: { [fx.currency]: 55 }, source_file: null });
      clearAggregationCache();
      const row = buildFacturaciones(cardId, []).find((r) => r.close_date_iso === days.feedClose)!;
      expect(row.is_provisional_close).toBe(true);
      expect(row.facturado).toBe(55);
      expect(row.facturado_other_streams).toEqual([]);
      db.prepare(`DELETE FROM cc_feed_billing_closes WHERE account_id = ?`).run(cardId);
      clearAggregationCache();
    });

    it("records a payment entered by hand in the card's currency and plants its line", () => {
      const result = recordManualCardPayment({
        from_account_id: cashId,
        card_account_id: cardId,
        amount: 12.349,
        currency: fx.currency,
        paid_on: days.manual,
      });
      expect(result.status).toBe("recorded");
      expect(result.card_line).toBe("planted");
      const planted = listPlantedPaymentLines(cardId).find((p) => p.line_id === result.planted_line_id)!;
      expect(planted).toMatchObject({ currency: fx.currency, amount: 12.35, paid_on: days.manual });
      const stored = db
        .prepare(`SELECT merchant, ${minorAmountSql("amount_minor", "currency")} AS amount, currency, kind FROM cc_statement_lines WHERE id = ?`)
        .get(result.planted_line_id) as { merchant: string; amount: number; currency: string; kind: string };
      // The card's main statement is in this currency, so its payment is a «PAGO».
      expect(stored).toEqual({ merchant: "PAGO", amount: -12.35, currency: fx.currency, kind: "card_payment" });
      const transfer = loadCardPaymentTransfers().find((t) => t.movement_id === result.transfer_movement_id)!;
      const money = cardPaymentMoney(transfer);
      expect(money.amount).toEqual({ value: 12.35, currency: fx.currency });
      expect(money.values[fx.currency]).toEqual({ value: 12.35, rate_source: "native" });
      // A second call for the same payment changes nothing.
      expect(
        recordManualCardPayment({ from_account_id: cashId, card_account_id: cardId, amount: 12.35, currency: fx.currency, paid_on: days.manual }).status
      ).toBe("already_recorded");
    });

    it("pairs a traspaso de deuda onto the main statement from another currency, at the bank's conversion", () => {
      const other = fx.currency === "eur" ? "usd" : "eur";
      const stored = convertCurrency(1, other, fx.currency, days.closeB, { side: "mid", storedOnly: true })!;
      expect(stored).toBeGreaterThan(0);
      // The bank's conversion: 3 % over the stored rate of the close.
      const fromAmount = 40;
      const toAmount = Math.round(fromAmount * stored * 1.03 * 100) / 100;
      const mainStatement = (
        db.prepare(`SELECT id FROM cc_statements WHERE account_id = ? AND statement_date = ?`).get(cardId, ddmm(days.closeB)) as { id: number }
      ).id;
      const otherStatement = Number(
        db
          .prepare(
            `INSERT INTO cc_statements (account_id, card_group, source_pdf, statement_date, period_to, currency, layout, pay_by)
             VALUES (?, ?, ?, ?, ?, ?, 'compact', ?)`
          )
          .run(cardId, fx.cardGroup, `${NOTE}-traspaso-${other}.pdf`, ddmm(days.closeB), ddmm(days.closeB), other, ddmm(days.payByB)).lastInsertRowid
      );
      const lineStmt = db.prepare(
        `INSERT INTO cc_statement_lines (statement_id, transaction_date, merchant, amount_minor, currency, installment_flag, kind, dedupe_key)
         VALUES (?, ?, 'TRASPASO DEUDA VITEST', ?, ?, 0, 'card_debt_transfer', ?)`
      );
      const line = {
        run: (st: number, d: string, amt: number, cur: string, key: string) => lineStmt.run(st, d, toMinorIn(amt, cur), cur, key),
      };
      const toLine = Number(line.run(mainStatement, ddmm(days.purchaseB), toAmount, fx.currency, `${NOTE}-traspaso-to`).lastInsertRowid);
      const fromLine = Number(line.run(otherStatement, ddmm(days.purchaseB), -fromAmount, other, `${NOTE}-traspaso-from`).lastInsertRowid);
      try {
        expect(computeCcTraspasoDeudaPairsForAccount(cardId)).toEqual([
          {
            statement_date: ddmm(days.closeB),
            to_line_id: toLine,
            to_currency: fx.currency,
            to_amount: toAmount,
            from_line_id: fromLine,
            from_currency: other,
            from_amount: fromAmount,
          },
        ]);
        expect(relinkCcTraspasoDeudaLinksForAccount(cardId)).toEqual({ links: 1 });
        clearAggregationCache();
        // The pair is one reclassification: the abono is valued at minus what the cargo is booked at.
        const lines = normalizedPostCloseLines(cardId);
        const to = lines.find((l) => l.key.startsWith(`${NOTE}-traspaso-to|`))!;
        const from = lines.find((l) => l.key.startsWith(`${NOTE}-traspaso-from|`))!;
        // The cargo is in the card's frame: booked as it is.
        expect(to.frame_value).toBe(toAmount);
        expect(from).toMatchObject({ currency: other, amount: -fromAmount, frame_value: -to.frame_value! });
        // A conversion far from the stored rate of the close is two unrelated lines.
        db.prepare(`UPDATE cc_statement_lines SET amount_minor = ? WHERE id = ?`).run(toMinorIn(toAmount * 2, fx.currency), toLine);
        expect(() => computeCcTraspasoDeudaPairsForAccount(cardId)).toThrow(/implied rate .* is more than a factor of/);
        // The cargo belongs on the main statement: two legs outside it do not pair.
        db.prepare(`UPDATE cc_statement_lines SET currency = ? WHERE id = ?`).run(other, toLine);
        expect(() => computeCcTraspasoDeudaPairsForAccount(cardId)).toThrow(
          new RegExp(`exactly one ${fx.currency.toUpperCase()} leg and one leg in another currency, got 2 ${other}`)
        );
      } finally {
        db.prepare(`DELETE FROM cc_traspaso_deuda_links WHERE account_id = ?`).run(cardId);
        db.prepare(`DELETE FROM cc_statement_lines WHERE id IN (?, ?)`).run(toLine, fromLine);
        db.prepare(`DELETE FROM cc_statements WHERE id = ?`).run(otherStatement);
        clearAggregationCache();
      }
    });

    it("writes a facturación as the issuer states it in the card's currency, then cross-checks it", () => {
      const close = `${y}-06-05`;
      const statementPayload = (amount: number, currency: string = fx.currency): CardIssuerStatementPayload =>
        cardIssuerStatementSchema.parse({
          format: "issuer_statement",
          account: { issuer: fx.issuer, number: "4471" },
          statement_number: "007",
          close,
          pay_by: `${y}-06-30`,
          next_close: `${y}-07-05`,
          titular_last4: null,
          statements: [
            {
              currency,
              document: `${NOTE}-issuer.json`,
              billed_total: amount,
              payments_total: 20,
              lines: [
                {
                  kind: "purchase",
                  transaction_date: `${y}-05-20`,
                  posting_date: null,
                  merchant: "PAPELERIA VITEST",
                  amount,
                  origin_amount: null,
                  country: null,
                  place: null,
                  card_last4: null,
                  authorization_code: null,
                  installment: null,
                  raw_text: "vitest",
                },
                {
                  kind: "payment",
                  transaction_date: `${y}-05-25`,
                  posting_date: null,
                  merchant: "MONTO CANCELADO",
                  amount: -20,
                  origin_amount: null,
                  country: null,
                  place: null,
                  card_last4: null,
                  authorization_code: null,
                  installment: null,
                  raw_text: "vitest",
                },
              ],
            },
          ],
        });
      const stored = () =>
        db
          .prepare(
            `SELECT l.merchant, ${minorAmountSql("l.amount_minor", "l.currency")} AS amount, l.currency, ${minorAmountSql("s.monto_facturado_minor", "s.currency")} AS monto_facturado, ${minorAmountSql("s.monto_pagado_anterior_minor", "s.currency")} AS monto_pagado_anterior, s.next_period_to
             FROM cc_statement_lines l JOIN cc_statements s ON s.id = l.statement_id
             WHERE s.account_id = ? AND s.statement_date = ?`
          )
          .all(cardId, ddmm(close));
      try {
        const written = applyCardStatementToAccount(cardId, statementPayload(64.13));
        expect(written.statements.map((s) => [s.currency, s.outcome])).toEqual([[fx.currency, "written"]]);
        expect(written.written).toEqual({ currencies: [fx.currency], lines_inserted: 1, lines_restated: 0, removed_without_pair: [] });
        // The main statement: the payment is folded into the header, the line is in the card's currency.
        expect(stored()).toEqual([
          {
            merchant: "PAPELERIA VITEST",
            amount: 64.13,
            currency: fx.currency,
            monto_facturado: 64.13,
            monto_pagado_anterior: -20,
            next_period_to: ddmm(`${y}-07-05`),
          },
        ]);
        // Sent again unchanged: this source owns the close and does not rewrite it.
        const again = applyCardStatementToAccount(cardId, statementPayload(64.13));
        expect(again.statements.map((s) => [s.outcome, s.owner])).toEqual([["clean", "json"]]);
        expect(again.written).toBeNull();
        // A currency the issuer does not bill in (or the app does not know) is refused, never written.
        expect(() => applyCardStatementToAccount(cardId, statementPayload(5, fx.currency === "eur" ? "gbp" : "eur"))).toThrow(IngestRefusal);
      } finally {
        db.prepare(`DELETE FROM cc_statements WHERE account_id = ? AND statement_date = ?`).run(cardId, ddmm(close));
        db.prepare(`DELETE FROM valuations WHERE account_id = ?`).run(cardId);
        db.prepare(`DELETE FROM cc_billing_month_metrics WHERE account_id = ?`).run(cardId);
        clearAggregationCache();
      }
    });

    it("files a listing in an open bucket of the card's main currency and reads its lines at their own amount", () => {
      const listed = `${y}-04-20`;
      try {
        const result = insertLines(cardId, {
          lines: [{ transaction_date: listed, merchant: "FERRETERIA VITEST", currency: fx.currency, amount: 23.45, raw_line: "vitest" }],
          errors: [],
        });
        expect(result.inserted).toBe(1);
        const bucket = db
          .prepare(`SELECT id, currency, source_pdf FROM cc_statements WHERE account_id = ? AND source_kind = 'listing_open'`)
          .all(cardId) as { id: number; currency: string; source_pdf: string }[];
        // One bucket (the hand payment's planted line sits in it too), in the card's main currency.
        expect(bucket.map((b) => b.currency)).toEqual([fx.currency]);
        const bucketLine = listCcStatementLinesForStatement(bucket[0]!.id).find((l) => l.merchant === "FERRETERIA VITEST");
        expect(bucketLine).toMatchObject({ amount: 23.45, currency: fx.currency });
        // The reconcile row carries the line in its own currency, never as 0.
        const row = dbLineToReconcileRow(bucketLine!, { layout: "compact", source_pdf: bucket[0]!.source_pdf, source_kind: "listing_open" });
        expect(row).toMatchObject({ amount: 23.45, currency: fx.currency, family: "national" });
        // The statement that bills the purchase a day later is that purchase; another amount or currency is not.
        const billed = { ...bucketLine!, id: -1, transaction_date: ddmm(`${y}-04-21`), merchant: "FERRETERIA VITEST (T)" };
        expect(webPasteLineMatchesStatementLine(bucketLine!, { line: billed, currency: fx.currency })).toBe(true);
        expect(webPasteLineMatchesStatementLine(bucketLine!, { line: { ...billed, amount: 23.46 }, currency: fx.currency })).toBe(false);
        expect(webPasteLineMatchesStatementLine(bucketLine!, { line: { ...billed, currency: "clp" }, currency: "clp" })).toBe(false);
        // A line in any other currency keeps its own currency, which no statement of this one sums.
        expect(
          dbLineToReconcileRow({ ...bucketLine!, currency: "eur" }, { layout: "compact", source_pdf: "vitest", source_kind: "listing_open" })
        ).toMatchObject({ amount: 23.45, currency: "eur" });
      } finally {
        db.prepare(`DELETE FROM cc_statement_lines WHERE merchant = 'FERRETERIA VITEST' AND statement_id IN (SELECT id FROM cc_statements WHERE account_id = ?)`).run(cardId);
        db.prepare(`DELETE FROM import_batches WHERE id > ? AND kind = 'cc_web_paste'`).run(batchFloor);
        clearAggregationCache();
      }
    });

    it("refuses a hand payment in a currency the issuer does not bill in, or from an account in another currency", () => {
      expect(() =>
        recordManualCardPayment({ from_account_id: cashId, card_account_id: cardId, amount: 5, currency: "uf", paid_on: days.manual })
      ).toThrow();
      // Pesos: the card's issuer bills in its own currency only (no peso side).
      expect(() =>
        recordManualCardPayment({ from_account_id: cashId, card_account_id: cardId, amount: 5000, currency: "clp", paid_on: days.manual })
      ).toThrow(new RegExp(`CLP is not a currency the card's issuer \\(${fx.issuer}\\) bills in`));
    });
  });
}
