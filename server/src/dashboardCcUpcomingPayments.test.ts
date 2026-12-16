import { requireAt } from "./requireAt.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "./db.js";
import { facturacionRowFigures, type CcFacturacionRow } from "./ccBillingViews.js";
import {
  buildDashboardCcUpcomingPayments,
  ccUpcomingPaymentsFromCards,
  upcomingPaymentRows,
  type CcCardPayment,
  type CcCardPayments,
} from "./dashboardCcUpcomingPayments.js";
import { usdOtherStream } from "./test/facturadoOtherStream.js";

function fact(over: Partial<CcFacturacionRow> & Pick<CcFacturacionRow, "billing_month">): CcFacturacionRow {
  return {
    close_date: "",
    close_date_iso: `${over.billing_month}-24`,
    pay_by: null,
    pay_by_iso: null,
    pay_by_source: null,
    facturado: null,
    facturado_other_streams: usdOtherStream(null, null),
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

const TODAY = "2026-10-29";
const RATE = 1000;
const live = () => RATE;
type Paid = { clp?: CcCardPayment[]; usd?: CcCardPayment[]; open_credits?: Record<string, number>; open_net?: Record<string, number> };
/** A card's payments in pesos and dollars, as the builder hands them over (the open November nets what its row shows). */
const pays = (p: Paid): CcCardPayments => ({
  paid: { clp: p.clp ?? [], usd: p.usd ?? [] },
  open_credits: p.open_credits ?? { clp: 0, usd: 0 },
  open_net: p.open_net ?? facturacionRowFigures(november, "clp"),
});

// A card that closed October on the 26th (pesos and dollars) and keeps billing November.
const october = fact({
  billing_month: "2026-10",
  close_date_iso: "2026-10-26",
  pay_by_iso: "2026-11-10",
  pay_by_source: "statement",
  facturado: 2_000_000,
  facturado_other_streams: usdOtherStream(300, 300_000),
  facturado_total: 2_300_000,
});
const november = fact({
  billing_month: "2026-11",
  close_date_iso: "2026-11-24",
  close_date_source: "announced",
  pay_by_iso: "2026-12-10",
  pay_by_source: "derived",
  facturado: 400_000,
  facturado_other_streams: usdOtherStream(50, 50_000),
  facturado_total: 450_000,
  is_open_month: true,
});
const september = fact({
  billing_month: "2026-09",
  close_date_iso: "2026-09-24",
  pay_by_iso: "2026-10-09",
  pay_by_source: "statement",
  facturado: 900_000,
  facturado_total: 900_000,
});
const card = [september, october, november];
const none = pays({});

describe("upcoming card payments", () => {
  it("lists the latest closed facturación and the open one, oldest first", () => {
    const rows = upcomingPaymentRows(card, none, TODAY, "clp", live);
    expect(rows.map((r) => r.billing_month)).toEqual(["2026-10", "2026-11"]);
    expect(rows[0]).toMatchObject({
      close_observed: true,
      amount: 2_300_000,
      billed: 2_300_000,
      overdue: false,
      pay_by_source: "statement",
    });
    expect(rows[1]).toMatchObject({ close_observed: false, is_open_month: true, amount: 450_000 });
  });

  it("takes the payments made since the close off, per currency, and drops a row once paid", () => {
    // The peso side paid in full; the 2026-10-09 dollar payment paid September, not October.
    const pesosPaid: Paid = {
      clp: [{ date_iso: "2026-10-29", amount: 2_000_000 }],
      usd: [{ date_iso: "2026-10-09", amount: 300 }],
    };
    const rows = upcomingPaymentRows(card, pays(pesosPaid), TODAY, "clp", live);
    expect(rows[0]).toMatchObject({ billing_month: "2026-10", amount: 300_000, billed: 2_300_000 });
    const allPaid = { ...pesosPaid, usd: [{ date_iso: "2026-10-30", amount: 300 }] };
    expect(upcomingPaymentRows(card, pays(allPaid), TODAY, "clp", live).map((r) => r.billing_month)).toEqual(["2026-11"]);
  });

  it("applies the open cycle's credits to the closed facturación first", () => {
    // A nota de crédito of US$7,50 after the close: paying US$292,50 settles October, and November
    // (whose facturado nets the nota) gets it back.
    const rows = upcomingPaymentRows(
      card,
      pays({
        clp: [{ date_iso: "2026-10-28", amount: 2_000_000 }],
        usd: [{ date_iso: "2026-10-28", amount: 292.5 }],
        open_credits: { clp: 0, usd: 7.5 },
      }),
      TODAY,
      "clp",
      live
    );
    expect(rows.map((r) => r.billing_month)).toEqual(["2026-11"]);
    expect(requireAt(rows, 0, "upcoming payment row").amount).toBe(400_000 + 57_500);
  });

  it("carries an overpayment into the open facturación, same currency", () => {
    const rows = upcomingPaymentRows(
      card,
      pays({ clp: [{ date_iso: "2026-10-28", amount: 2_100_000 }], usd: [{ date_iso: "2026-10-28", amount: 300 }] }),
      TODAY,
      "clp",
      live
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ billing_month: "2026-11", amount: 300_000 + 50_000, billed: 450_000 });
  });

  it("keeps a closed facturación past its pay-by while it still owes, marked overdue", () => {
    const rows = upcomingPaymentRows(card, none, "2026-11-12", "clp", live);
    expect(rows[0]).toMatchObject({ billing_month: "2026-10", overdue: true, amount: 2_300_000 });
    const block = ccUpcomingPaymentsFromCards(
      [{ account_id: 1, name: "Card", frame: "clp", facturaciones: card, payments: none }],
      "2026-11-12",
      () => live,
      null
    );
    // The overdue October is due now (November), beside the open November's December pay-by.
    const total = (m: (typeof block.months)[number]) => m.payments.reduce((a, p) => a + p.row.amount, 0);
    expect(block.months.map((m) => [m.pay_month, total(m), m.payments.map((p) => p.row.billing_month)])).toEqual([
      ["2026-11", 2_300_000, ["2026-10"]],
      ["2026-12", 450_000, ["2026-11"]],
    ]);
  });

  it("does not read today's rate when no dollars are owed", () => {
    const rows = upcomingPaymentRows([september], none, TODAY, "clp", () => {
      throw new Error("no rate");
    });
    expect(rows.map((r) => r.billing_month)).toEqual(["2026-09"]);
  });

  it("groups the rows by pay-by month with their total, and leaves out cards with nothing pending", () => {
    const paid = pays({ clp: [{ date_iso: "2026-10-01", amount: 900_000 }] });
    const block = ccUpcomingPaymentsFromCards(
      [
        { account_id: 1, name: "Card A", frame: "clp", facturaciones: card, payments: none },
        { account_id: 2, name: "Card B", frame: "clp", facturaciones: [september], payments: paid },
      ],
      TODAY,
      () => live,
      "/liabilities"
    );
    expect(block.months.flatMap((m) => m.payments.map((p) => [p.account_id, p.row.amount]))).toEqual([
      [1, 2_300_000],
      [1, 450_000],
    ]);
    expect(block.months.map((m) => m.pay_month)).toEqual(["2026-11", "2026-12"]);
    expect(block.liabilities_route_path).toBe("/liabilities");
  });

  describe("a card billed in dollars with a euro side (frame usd)", () => {
    const EUR_USD = 1.1;
    const eurSide = (amount: number | null, usd: number | null) => [
      { currency: "eur", amount, billing_amount: usd, rate: usd == null ? null : EUR_USD, rate_source: null },
    ];
    const octoberUsd = { ...october, facturado: 2_000, facturado_other_streams: eurSide(300, 330), facturado_total: 2_330 };
    const novemberUsd = { ...november, facturado: 400.25, facturado_other_streams: eurSide(50.1, 55.11), facturado_total: 455.36 };
    const usdCard = [octoberUsd, novemberUsd];
    const usdPays = (usd: CcCardPayment[], eur: CcCardPayment[]): CcCardPayments => ({
      paid: { usd, eur },
      open_credits: { usd: 0, eur: 0 },
      open_net: facturacionRowFigures(novemberUsd, "usd"),
    });
    /** Today's mid in the dollar frame: only euros have one; pesos must never be asked for. */
    const usdLive = (c: string): number => {
      if (c !== "eur") throw new Error(`asked for a ${c} rate in a dollar frame`);
      return EUR_USD;
    };

    it("owes in dollars, the euros at today's mid in dollars, and nothing in pesos", () => {
      const rows = upcomingPaymentRows(usdCard, usdPays([], []), TODAY, "usd", usdLive);
      expect(rows.map((r) => [r.billing_month, r.currency, r.amount, r.billed, r.owed])).toEqual([
        ["2026-10", "usd", 2_330, 2_330, { usd: 2_000, eur: 300 }],
        ["2026-11", "usd", 455.36, 455.36, { usd: 400.25, eur: 50.1 }],
      ]);
      for (const r of rows) expect(Object.keys(r.owed)).not.toContain("clp");
    });

    it("takes dollar and euro payments off their own side; the dollars paid never convert", () => {
      const rows = upcomingPaymentRows(usdCard, usdPays([{ date_iso: "2026-10-28", amount: 2_000 }], [{ date_iso: "2026-10-28", amount: 100 }]), TODAY, "usd", () => EUR_USD);
      expect(rows[0]).toMatchObject({ billing_month: "2026-10", currency: "usd", amount: 220, owed: { usd: 0, eur: 200 } });
    });

    it("groups a dollar card and a peso card each in its own frame", () => {
      const block = ccUpcomingPaymentsFromCards(
        [
          { account_id: 1, name: "Pesos", frame: "clp", facturaciones: card, payments: none },
          { account_id: 2, name: "Dollars", frame: "usd", facturaciones: usdCard, payments: usdPays([], []) },
        ],
        TODAY,
        (frame) => (frame === "usd" ? usdLive : live),
        null
      );
      const dueNovember = block.months.find((m) => m.pay_month === "2026-11")!;
      expect(dueNovember.payments.map((p) => [p.account_id, p.row.currency, p.row.amount])).toEqual([
        [1, "clp", 2_300_000],
        [2, "usd", 2_330],
      ]);
    });
  });

  it("throws on an open facturación without a pay-by", () => {
    expect(() =>
      upcomingPaymentRows(
        [fact({ billing_month: "2026-11", is_open_month: true, facturado: 1, facturado_total: 1 })],
        none,
        TODAY,
        "clp",
        live
      )
    ).toThrow(/no pay-by/);
  });

  describe("builder", () => {
    let accountId = 0;

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-10-29T15:00:00Z"));
      const bucket = db
        .prepare(`SELECT id FROM asset_groups WHERE slug IN ('credit_card', 'credit_cards__credit_card') LIMIT 1`)
        .get() as { id: number };
      const importKey = "credit_card_master|santander|vitest-upcoming-payments-9922";
      accountId = Number(
        db
          .prepare(`INSERT INTO accounts (asset_group_id, name, notes, import_key) VALUES (?, 'Vitest · upcoming', ?, ?)`)
          .run(bucket.id, importKey, importKey).lastInsertRowid
      );
      db.prepare(
        `INSERT INTO credit_card_account_config (account_id, billing_cycle_start_day, billing_cycle_end_day, card_last4, issuer)
         VALUES (?, 21, 20, '9922', 'santander')`
      ).run(accountId);
      // A statements-only card that stopped billing months ago, settled: inactive.
      db.prepare(
        `INSERT INTO cc_statements (account_id, card_group, source_pdf, statement_date, period_from, period_to,
           card_last4, layout, currency, monto_facturado_minor)
         VALUES (?, 'santander', 'vitest upcoming 2026-03.pdf', '24/03/2026', '24/02/2026', '24/03/2026', '9922', 'compact', 'clp', 150000)`
      ).run(accountId);
    });

    afterEach(() => {
      vi.useRealTimers();
      db.prepare(`DELETE FROM cc_statements WHERE account_id = ?`).run(accountId);
      db.prepare(`DELETE FROM credit_card_account_config WHERE account_id = ?`).run(accountId);
      db.prepare(`DELETE FROM accounts WHERE id = ?`).run(accountId);
    });

    it("leaves inactive cards out", () => {
      const block = buildDashboardCcUpcomingPayments();
      const payments = block.months.flatMap((m) => m.payments);
      expect(payments.some((p) => p.account_id === accountId)).toBe(false);
      // At most two facturaciones per card: the latest closed one and the open one.
      const perCard = new Map<number, number>();
      for (const p of payments) perCard.set(p.account_id, (perCard.get(p.account_id) ?? 0) + 1);
      for (const n of perCard.values()) expect(n).toBeLessThanOrEqual(2);
    });
  });
});
