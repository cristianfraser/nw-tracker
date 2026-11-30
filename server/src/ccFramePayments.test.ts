import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { CcFacturacionRow } from "./ccBillingViews.js";

/**
 * Cards billed in dollars (the flip of wave 3 of docs/card-billing-frame-plan.md, simulated here
 * for this file's own cards): `cardBillingCurrency` answers the issuer's primary currency for the
 * cards a test registers in `flipped`, pesos for every other, and the plan write guard reads the
 * same frame.
 */
const flipped = vi.hoisted(() => new Set<number>());

vi.mock("./cards/cardCurrencies.js", async (importOriginal) => {
  const orig = await importOriginal<typeof import("./cards/cardCurrencies.js")>();
  const frameOf = (id: number): string => (flipped.has(id) ? orig.cardPrimaryStatementCurrency(id) : orig.cardBillingCurrency(id));
  return {
    ...orig,
    cardBillingCurrency: frameOf,
    assertPlanWriteCurrency: (id: number, what: string, frame?: string) => orig.assertPlanWriteCurrency(id, what, frame ?? frameOf(id)),
  };
});

// The setup file loads part of the card modules (the Vitest person's card fixtures) before this
// file's mock is in: load every module this file reads afresh, so all of them see the mock.
vi.resetModules();
const { db } = await import("./db.js");
const { clearAggregationCache } = await import("./cacheRegistry.js");
const { cardPayments, upcomingPaymentRows } = await import("./dashboardCcUpcomingPayments.js");
const { facturacionForeignRates, foreignDebtPaymentsForAccount } = await import("./ccFacturacionForeignRate.js");
const { cardOwedInFrameAtYmd } = await import("./ccInstallmentDebtDaily.js");
const { createManualCcInstallmentPurchase } = await import("./ccInstallmentManual.js");
const { assertPlanStorageCurrency, assertPlanWriteCurrency } = await import("./cards/cardCurrencies.js");
const { createTempCardMaster, deleteTempCardMaster } = await import("./test/tempCardMaster.js");

function fact(over: Partial<CcFacturacionRow> & Pick<CcFacturacionRow, "billing_month">): CcFacturacionRow {
  return {
    close_date: "",
    close_date_iso: `${over.billing_month}-24`,
    pay_by: null,
    pay_by_iso: null,
    pay_by_source: null,
    facturado: null,
    facturado_foreign: [],
    facturado_total: null,
    cuota_a_pagar: null,
    deuda_en_cuotas: null,
    is_open_month: false,
    is_provisional_close: false,
    is_next_cycle: false,
    close_date_source: "statement",
    provisional_estimate_total: null,
    ...over,
  };
}

const TODAY = "2097-03-20";
const noRate = (c: string): number => {
  throw new Error(`asked for a ${c} rate`);
};

describe("a card billed in dollars (frame usd)", () => {
  let card = 0;

  beforeAll(() => {
    card = createTempCardMaster({ issuer: "lonestar", last4: "8801", key: "vitest-frame-payments-usd" });
    flipped.add(card);
  });
  afterAll(() => {
    flipped.delete(card);
    deleteTempCardMaster(card);
    clearAggregationCache();
  });
  beforeEach(() => clearAggregationCache());

  it("its own dollar PAGO after the close is a frame payment, and the closed facturación stops being owed", () => {
    const statementId = Number(
      db
        .prepare(
          `INSERT INTO cc_statements (
             account_id, card_group, source_pdf, statement_date, period_from, period_to,
             card_last4, layout, currency, monto_facturado, pay_by
           ) VALUES (?, 'A', 'vitest-frame-payments-usd.pdf', '24/09/2026', '25/08/2026', '24/09/2026', '8801', 'compact', 'usd', 250, '21/10/2026')`
        )
        .run(card).lastInsertRowid
    );
    db.prepare(
      `INSERT INTO cc_statement_lines (statement_id, transaction_date, merchant, amount, currency, installment_flag, dedupe_key, raw_line, kind)
       VALUES (?, '05/10/2026', 'PAGO', -250.4, 'usd', 0, 'vitest-frame-payments-pago', 'vitest', 'card_payment')`
    ).run(statementId);

    const payments = cardPayments(card, []);
    expect(payments.paid).toEqual({ usd: [{ date_iso: "2026-10-05", amount: 250.4 }] });

    const september = fact({
      billing_month: "2026-09",
      close_date_iso: "2026-09-24",
      pay_by_iso: "2026-10-21",
      pay_by_source: "statement",
      facturado: 250.4,
      facturado_total: 250.4,
    });
    const october = fact({
      billing_month: "2026-10",
      close_date_iso: "2026-10-24",
      close_date_source: "announced",
      pay_by_iso: "2026-11-18",
      pay_by_source: "derived",
      facturado: 40.1,
      facturado_total: 40.1,
      is_open_month: true,
    });
    const rows = upcomingPaymentRows([september, october], payments, "2026-10-20", "usd", noRate);
    expect(rows.map((r) => [r.billing_month, r.currency, r.amount, r.owed])).toEqual([["2026-10", "usd", 40.1, { usd: 40.1 }]]);
  });

  it("owes in its own frame on a day no dollar-to-peso rate exists", () => {
    db.prepare(`INSERT INTO cc_owed_anchors (account_id, as_of_date, currency, amount) VALUES (?, '2097-01-10', 'usd', 123.45)`).run(card);
    try {
      clearAggregationCache();
      expect(cardOwedInFrameAtYmd(card, "2097-01-15", "usd")).toBe(123.45);
    } finally {
      db.prepare(`DELETE FROM cc_owed_anchors WHERE account_id = ?`).run(card);
    }
  });

  it("refuses to write a cuota plan, though the card has none yet", () => {
    // The read guard says nothing while no plan row exists; the write guard throws before any.
    expect(() => assertPlanStorageCurrency(card)).not.toThrow();
    expect(() => assertPlanWriteCurrency(card, "vitest")).toThrow(/bills in USD .* need wave 4/);
    expect(() =>
      createManualCcInstallmentPurchase(card, {
        purchase_date: "2097-03-01",
        total_amount_clp: 300,
        cuotas_totales: 3,
        merchant: "VITEST PLAN",
      })
    ).toThrow(/createManualCcInstallmentPurchase: card \d+ bills in USD/);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM cc_installment_purchases WHERE account_id = ?`).get(card)).toEqual({ n: 0 });
  });
});

describe("a dollar card's euro side paid with euros bought with pesos", () => {
  let card = 0;
  let checking = 0;

  beforeAll(() => {
    card = createTempCardMaster({ issuer: "atlantic", last4: "8802", key: "vitest-frame-payments-eur" });
    flipped.add(card);
    const group = db
      .prepare(`SELECT id FROM asset_groups WHERE slug IN ('credit_card', 'credit_cards__credit_card') LIMIT 1`)
      .get() as { id: number };
    checking = Number(
      db
        .prepare(`INSERT INTO accounts (asset_group_id, name, notes, import_key) VALUES (?, 'Vitest · frame payments checking', ?, ?)`)
        .run(group.id, "vitest-frame-payments-checking", "vitest-frame-payments-checking").lastInsertRowid
    );
    db.prepare(
      `INSERT INTO movements (from_account_id, to_account_id, amount, currency, counter_amount, counter_currency, occurred_on, note, flow_kind)
       VALUES (?, ?, 108000, 'clp', 100, 'eur', '2097-03-05', 'vitest-frame-payments-divisas', 'pago_tarjeta')`
    ).run(checking, card);
    clearAggregationCache();
  });
  afterAll(() => {
    flipped.delete(card);
    db.prepare(`DELETE FROM movements WHERE from_account_id = ? OR to_account_id = ?`).run(checking, card);
    db.prepare(`DELETE FROM accounts WHERE id = ?`).run(checking);
    deleteTempCardMaster(card);
    clearAggregationCache();
  });

  it("is listed as a euro debt payment with the pesos that left", () => {
    expect(foreignDebtPaymentsForAccount(card, "eur")).toEqual([
      { date_iso: "2097-03-05", amount: 100, paid: { amount: 108_000, currency: "clp" } },
    ]);
  });

  it("states no paid rate into the dollar frame", () => {
    const rates = facturacionForeignRates(
      [{ billing_month: "2097-02", close_date_iso: "2097-02-24", pay_by_iso: "2097-03-21" }],
      foreignDebtPaymentsForAccount(card, "eur"),
      { frame: "usd", todayYmd: TODAY, payByRate: () => 1.08, liveRate: () => 1.1 }
    );
    expect(rates.get("2097-02")).toEqual({ frame_per_unit: 1.1, source: "live", paid_amount: 0 });
  });

  it("counts against the euro owed", () => {
    const payments = cardPayments(card, []);
    expect(payments.paid.eur).toEqual([{ date_iso: "2097-03-05", amount: 100 }]);
    const closed = fact({
      billing_month: "2097-02",
      close_date_iso: "2097-02-24",
      pay_by_iso: "2097-03-21",
      pay_by_source: "statement",
      facturado: 0,
      facturado_foreign: [{ currency: "eur", amount: 100, billing_amount: 110, rate: 1.1, rate_source: "live" }],
      facturado_total: 110,
    });
    expect(upcomingPaymentRows([closed], payments, TODAY, "usd", noRate)).toEqual([]);
  });
});
