import { minorAmountSql } from "./moneySql.js";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { facturacionRowFigures, type CcFacturacionRow } from "./ccBillingViews.js";
import { db } from "./db.js";
import { clearAggregationCache } from "./cacheRegistry.js";
import { cardPayments, upcomingPaymentRows } from "./dashboardCcUpcomingPayments.js";
import { facturacionStreamRates, streamDebtPaymentsForAccount } from "./ccFacturacionStreamRate.js";
import { cardOwedInFrameAtYmd } from "./ccInstallmentDebtDaily.js";
import { createManualCcInstallmentPurchase } from "./ccInstallmentManual.js";
import { createTempCardMaster, deleteTempCardMaster } from "./test/tempCardMaster.js";

// Cards billed in dollars: `cardBillingCurrency` answers the issuer's primary currency.

function fact(over: Partial<CcFacturacionRow> & Pick<CcFacturacionRow, "billing_month">): CcFacturacionRow {
  return {
    close_date: "",
    close_date_iso: `${over.billing_month}-24`,
    pay_by: null,
    pay_by_iso: null,
    pay_by_source: null,
    facturado: null,
    facturado_other_streams: [],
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
  });
  afterAll(() => {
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
             card_last4, layout, currency, monto_facturado_minor, pay_by
           ) VALUES (?, 'A', 'vitest-frame-payments-usd.pdf', '24/09/2026', '25/08/2026', '24/09/2026', '8801', 'compact', 'usd', 25000, '21/10/2026')`
        )
        .run(card).lastInsertRowid
    );
    db.prepare(
      `INSERT INTO cc_statement_lines (statement_id, transaction_date, merchant, amount_minor, currency, installment_flag, dedupe_key, raw_line, kind)
       VALUES (?, '05/10/2026', 'PAGO', -25040, 'usd', 0, 'vitest-frame-payments-pago', 'vitest', 'card_payment')`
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
    // The open October as its row states it (no line of it on file here).
    const rows = upcomingPaymentRows([september, october], { ...payments, open_net: facturacionRowFigures(october, "usd") }, "2026-10-20", "usd", noRate);
    expect(rows.map((r) => [r.billing_month, r.currency, r.amount, r.owed])).toEqual([["2026-10", "usd", 40.1, { usd: 40.1 }]]);
  });

  it("omits a facturación paid to the cent, in one payment or in two whose float sum is off by an ulp", () => {
    const closed = fact({
      billing_month: "2026-09",
      close_date_iso: "2026-09-24",
      pay_by_iso: "2026-10-21",
      pay_by_source: "statement",
      facturado: 1680.38,
      facturado_total: 1680.38,
    });
    const open = fact({
      billing_month: "2026-10",
      close_date_iso: "2026-10-24",
      close_date_source: "announced",
      pay_by_iso: "2026-11-18",
      pay_by_source: "derived",
      facturado: 19.99,
      facturado_total: 19.99,
      is_open_month: true,
    });
    const rows = (paid: { date_iso: string; amount: number }[]) =>
      upcomingPaymentRows([closed, open], { paid: { usd: paid }, open_credits: { usd: 0 }, open_net: facturacionRowFigures(open, "usd") }, "2026-10-20", "usd", noRate).map((r) => [
        r.billing_month,
        r.amount,
        r.owed,
      ]);
    expect(rows([{ date_iso: "2026-10-05", amount: 1680.38 }])).toEqual([["2026-10", 19.99, { usd: 19.99 }]]);
    // 1643,28 + 37,1 is 1680,3799999999999: what is left is float noise, not a debt.
    expect(1643.28 + 37.1).not.toBe(1680.38);
    expect(
      rows([
        { date_iso: "2026-10-05", amount: 1643.28 },
        { date_iso: "2026-10-06", amount: 37.1 },
      ])
    ).toEqual([["2026-10", 19.99, { usd: 19.99 }]]);
    // A cent short is still owed: a cent.
    expect(
      rows([
        { date_iso: "2026-10-05", amount: 1643.28 },
        { date_iso: "2026-10-06", amount: 37.09 },
      ])
    ).toEqual([
      ["2026-09", 0.01, { usd: 0.01 }],
      ["2026-10", 19.99, { usd: 19.99 }],
    ]);
  });

  it("owes in its own frame on a day no dollar-to-peso rate exists", () => {
    // While its September statement is the last one due: later the card's debt is not known, its statements having stopped.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-20T15:00:00Z"));
    db.prepare(`INSERT INTO cc_owed_anchors (account_id, as_of_date, currency, amount) VALUES (?, '2097-01-10', 'usd', 123.45)`).run(card);
    try {
      clearAggregationCache();
      expect(cardOwedInFrameAtYmd(card, "2097-01-15", "usd")).toBe(123.45);
    } finally {
      vi.useRealTimers();
      db.prepare(`DELETE FROM cc_owed_anchors WHERE account_id = ?`).run(card);
    }
  });

  it("writes a hand-made cuota plan in the card's dollars, to the cent and no finer", () => {
    const { id } = createManualCcInstallmentPurchase(card, {
      purchase_date: "2097-03-01",
      total_amount: 300.05,
      cuotas_totales: 3,
      merchant: "VITEST PLAN",
    });
    try {
      expect(db.prepare(`SELECT ${minorAmountSql("total_amount_minor", "currency")} AS total_amount, currency FROM cc_installment_purchases WHERE id = ?`).get(id)).toEqual({
        total_amount: 300.05,
        currency: "usd",
      });
      expect(() =>
        createManualCcInstallmentPurchase(card, { purchase_date: "2097-03-01", total_amount: 300.055, cuotas_totales: 3, merchant: "VITEST PLAN" })
      ).toThrow(/more decimals than USD/);
    } finally {
      db.prepare(`DELETE FROM cc_installment_purchases WHERE id = ?`).run(id);
    }
  });
});

describe("a dollar card's euro side paid with euros bought with pesos", () => {
  let card = 0;
  let checking = 0;

  beforeAll(() => {
    card = createTempCardMaster({ issuer: "atlantic", last4: "8802", key: "vitest-frame-payments-eur" });
    const group = db
      .prepare(`SELECT id FROM asset_groups WHERE slug IN ('credit_card', 'credit_cards__credit_card') LIMIT 1`)
      .get() as { id: number };
    checking = Number(
      db
        .prepare(`INSERT INTO accounts (asset_group_id, name, notes, import_key) VALUES (?, 'Vitest · frame payments checking', ?, ?)`)
        .run(group.id, "vitest-frame-payments-checking", "vitest-frame-payments-checking").lastInsertRowid
    );
    db.prepare(
      `INSERT INTO movements (from_account_id, to_account_id, amount_minor, currency, counter_amount_minor, counter_currency, occurred_on, note, flow_kind)
       VALUES (?, ?, 108000, 'clp', 10000, 'eur', '2097-03-05', 'vitest-frame-payments-divisas', 'pago_tarjeta')`
    ).run(checking, card);
    clearAggregationCache();
  });
  afterAll(() => {
    db.prepare(`DELETE FROM movements WHERE from_account_id = ? OR to_account_id = ?`).run(checking, card);
    db.prepare(`DELETE FROM accounts WHERE id = ?`).run(checking);
    deleteTempCardMaster(card);
    clearAggregationCache();
  });

  it("is listed as a euro debt payment with the pesos that left", () => {
    expect(streamDebtPaymentsForAccount(card, "eur")).toEqual([
      { date_iso: "2097-03-05", amount: 100, paid: { amount: 108_000, currency: "clp" } },
    ]);
  });

  it("states no paid rate into the dollar frame", () => {
    const rates = facturacionStreamRates(
      [{ billing_month: "2097-02", close_date_iso: "2097-02-24", pay_by_iso: "2097-03-21" }],
      streamDebtPaymentsForAccount(card, "eur"),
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
      facturado_other_streams: [{ currency: "eur", amount: 100, billing_amount: 110, rate: 1.1, rate_source: "live" }],
      facturado_total: 110,
    });
    expect(upcomingPaymentRows([closed], payments, TODAY, "usd", noRate)).toEqual([]);
  });
});
