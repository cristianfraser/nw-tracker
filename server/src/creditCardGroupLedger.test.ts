import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { CcBillingDetailMonthRow, CcFacturacionRow, CcFacturacionServedRow } from "./ccBillingViews.js";
import type { CcHistorialChartPoint } from "./creditCardChartSeries.js";
import { accountTodayValue, todayValueInUnit } from "./accountTodayValue.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import {
  creditCardGroupLedgerResponse,
  mergeCreditCardLedgers,
  mergeMembersInUnit,
  memberLedgerInUnit,
  resolveCcMasterAccountIds,
} from "./creditCardGroupLedger.js";
import { db } from "./db.js";
import { roundToCurrency, sumInCurrency } from "./displayUnits.js";
import { convertCurrency } from "./rates.js";
import { creditCardInstallmentsResponse } from "./creditCardInstallments.js";
import { usdOtherStream } from "./test/facturadoOtherStream.js";

/** A card's row as its payload serves it, from a row whose cuotas are all its frame stream's (`servedFacturaciones`). */
function served(row: CcFacturacionRow, frame: string): CcFacturacionServedRow {
  const { facturado, facturado_other_streams, ...rest } = row;
  return {
    ...rest,
    streams: [
      { currency: frame, facturado, cuota_a_pagar: row.cuota_a_pagar, deuda_en_cuotas: row.deuda_en_cuotas, billing_amount: facturado, rate: null, rate_source: null },
      ...facturado_other_streams
        .filter((f) => f.amount != null || f.billing_amount != null || f.rate != null)
        .map((f) => ({ currency: f.currency, facturado: f.amount, cuota_a_pagar: null, deuda_en_cuotas: null, billing_amount: f.billing_amount, rate: f.rate, rate_source: f.rate_source })),
    ],
  };
}

function ledgerStub(
  partial: Partial<ReturnType<typeof creditCardInstallmentsResponse>>
): ReturnType<typeof creditCardInstallmentsResponse> {
  return {
    account_id: partial.account_id ?? 1,
    billing_currency: partial.billing_currency ?? "clp",
    has_installment_ledger: partial.has_installment_ledger ?? false,
    has_imported_statements: partial.has_imported_statements ?? false,
    meta: partial.meta ?? null,
    purchases: partial.purchases ?? [],
    active_purchases_max_installments: partial.active_purchases_max_installments ?? 0,
    purchases_completed: partial.purchases_completed ?? [],
    months: partial.months ?? [],
    by_currency: partial.by_currency ?? [],
    totals: partial.totals ?? {
      total_remaining_principal: 0,
      next_calendar_month_total: null,
      next_calendar_month: null,
    },
    ...partial,
  };
}

describe("mergeCreditCardLedgers", () => {
  it("sums the credit line over masters and voids the total when one has no configured cupo", () => {
    const a = ledgerStub({
      account_id: 1,
      open_billing_month: "2026-09",
      cupo: { total: 12_000_000, used: 8_000_000, available: 4_000_000, billing_month: "2026-09" },
    });
    const b = ledgerStub({
      account_id: 2,
      open_billing_month: "2026-09",
      cupo: { total: 3_000_000, used: 1_000_000, available: 2_000_000, billing_month: "2026-09" },
    });
    expect(mergeCreditCardLedgers([a, b]).cupo).toEqual({
      total: 15_000_000,
      used: 9_000_000,
      available: 6_000_000,
      billing_month: "2026-09",
    });

    const c = ledgerStub({
      account_id: 3,
      open_billing_month: "2026-09",
      cupo: { total: null, used: 500_000, available: null, billing_month: "2026-09" },
    });
    expect(mergeCreditCardLedgers([a, c]).cupo).toEqual({
      total: null,
      used: 8_500_000,
      available: null,
      billing_month: "2026-09",
    });

    // No master carries a snapshot → the group carries none either.
    expect(mergeCreditCardLedgers([ledgerStub({ account_id: 1 }), ledgerStub({ account_id: 2 })]).cupo).toBeUndefined();
  });

  it("reads the same whichever card was created first: the last close, the first pay-by, agreed rates", () => {
    const member = (id: number, day: string, payBy: string | null, source: "statement" | "derived" | null, rate: number) =>
      ledgerStub({
        account_id: id,
        facturaciones: [
          served(
            {
              billing_month: "2025-01", close_date: `${day}/01/2025`, close_date_iso: `2025-01-${day}`, pay_by: payBy, pay_by_iso: payBy, pay_by_source: source,
              facturado: id * 1_000, facturado_other_streams: usdOtherStream(id, id * rate, rate), facturado_total: id * (1_000 + rate), cuota_a_pagar: null, deuda_en_cuotas: null,
              is_open_month: false, is_provisional_close: false, is_next_cycle: false, close_date_source: "statement", provisional_estimate_total: null,
            },
            "clp"
          ),
        ],
      });
    const [a, b, c] = [member(1, "22", "2025-02-10", "derived", 900), member(2, "26", null, null, 950), member(3, "24", "2025-02-10", "statement", 900)];
    const merged = mergeCreditCardLedgers([a, b, c]);
    expect(merged.facturaciones![0]).toMatchObject({
      close_date: "26/01/2025", close_date_iso: "2025-01-26", pay_by_iso: "2025-02-10", pay_by_source: "statement",
      streams: [{ currency: "clp" }, { currency: "usd", rate: null, rate_source: null }],
    });
    for (const order of [[a, c, b], [b, a, c], [b, c, a], [c, a, b], [c, b, a]]) expect(mergeCreditCardLedgers(order)).toEqual(merged);
    expect(mergeCreditCardLedgers([c, a]).facturaciones![0]!.streams[1]).toMatchObject({ rate: 900 });
  });

  it("sums facturaciones, totals and card numbers", () => {
    const a = ledgerStub({
      account_id: 1,
      facturaciones: [
        {
          billing_month: "2025-01",
          close_date: "2025-01-20",
          close_date_iso: "2025-01-20",
          pay_by: null,
          pay_by_iso: null,
          pay_by_source: null,
          facturado: 100_000,
          facturado_other_streams: usdOtherStream(null, null),
          facturado_total: 100_000,
          cuota_a_pagar: 50_000,
          deuda_en_cuotas: 120_000,
          is_open_month: false,
          is_provisional_close: false,
          is_next_cycle: false,
          close_date_source: "statement" as const,
          provisional_estimate_total: null,
        },
      ].map((r) => served(r, "clp")),
      totals: {
        total_remaining_principal: 200_000,
        next_calendar_month: "2025-02",
        next_calendar_month_total: 30_000,
      },
      associated_card_last4s: ["4242"],
    });
    const b = ledgerStub({
      account_id: 2,
      facturaciones: [
        {
          billing_month: "2025-01",
          close_date: "2025-01-21",
          close_date_iso: "2025-01-21",
          pay_by: null,
          pay_by_iso: null,
          pay_by_source: null,
          facturado: 80_000,
          facturado_other_streams: usdOtherStream(null, null),
          facturado_total: 80_000,
          cuota_a_pagar: 20_000,
          deuda_en_cuotas: null,
          is_open_month: false,
          is_provisional_close: false,
          is_next_cycle: false,
          close_date_source: "statement" as const,
          provisional_estimate_total: null,
        },
      ].map((r) => served(r, "clp")),
      totals: {
        total_remaining_principal: 150_000,
        next_calendar_month: "2025-02",
        next_calendar_month_total: 25_000,
      },
      associated_card_last4s: ["4111"],
    });

    const merged = mergeCreditCardLedgers([a, b]);
    expect(merged.account_id).toBe(0);
    expect(merged.facturaciones?.[0]?.streams).toEqual([
      { currency: "clp", facturado: 180_000, cuota_a_pagar: 70_000, deuda_en_cuotas: 120_000, billing_amount: 180_000, rate: null, rate_source: null },
    ]);
    expect(merged.facturaciones?.[0]?.cuota_a_pagar).toBe(70_000);
    expect(merged.facturaciones?.[0]?.deuda_en_cuotas).toBe(120_000);
    expect(merged.totals.total_remaining_principal).toBe(350_000);
    expect(merged.totals.next_calendar_month).toBe("2025-02");
    expect(merged.totals.next_calendar_month_total).toBe(55_000);
    expect(merged.associated_card_last4s).toEqual(["4111", "4242"]);
  });

  it("sums members' cents to the coin: dollar cards' figures and a peso card's dollar side", () => {
    const row = (over: Partial<CcFacturacionRow>): CcFacturacionRow => ({
      billing_month: "2026-10",
      close_date: "2026-10-15",
      close_date_iso: "2026-10-15",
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
    });
    // 1643,28 + 37,1 and 0,1 + 0,2 are not 1680,38 and 0,3 in floating point.
    expect(1643.28 + 37.1).not.toBe(1680.38);
    const dollars = mergeCreditCardLedgers([
      ledgerStub({ account_id: 1, billing_currency: "usd", facturaciones: [served(row({ facturado: 1643.28, facturado_total: 1643.28, cuota_a_pagar: 0.1 }), "usd")] }),
      ledgerStub({ account_id: 2, billing_currency: "usd", facturaciones: [served(row({ facturado: 37.1, facturado_total: 37.1, cuota_a_pagar: 0.2 }), "usd")] }),
    ]);
    expect(dollars.facturaciones![0]).toMatchObject({ facturado_total: 1680.38, cuota_a_pagar: 0.3 });
    expect(dollars.facturaciones![0]!.streams[0]).toMatchObject({ currency: "usd", facturado: 1680.38, cuota_a_pagar: 0.3 });
    // A peso group: the members' dollar sides summed in dollars, to the cent.
    const pesos = mergeCreditCardLedgers([
      ledgerStub({ account_id: 1, facturaciones: [served(row({ facturado: 1_000, facturado_other_streams: usdOtherStream(1643.28, 1_500_000), facturado_total: 1_501_000 }), "clp")] }),
      ledgerStub({ account_id: 2, facturaciones: [served(row({ facturado: 2_000, facturado_other_streams: usdOtherStream(37.1, 34_000), facturado_total: 36_000 }), "clp")] }),
    ]);
    expect(pesos.facturaciones![0]!.streams.slice(1)).toEqual([
      { currency: "usd", facturado: 1680.38, cuota_a_pagar: null, deuda_en_cuotas: null, billing_amount: 1_534_000, rate: null, rate_source: null },
    ]);
    expect(pesos.facturaciones![0]).toMatchObject({ facturado_total: 1_537_000 });
    expect(pesos.facturaciones![0]!.streams[0]!.facturado).toBe(3_000);
  });

  it("stacks the historial's bars from each card's own bars", () => {
    const detailRow = (overrides: Partial<CcBillingDetailMonthRow>): CcBillingDetailMonthRow => ({
      billing_month: "2026-10",
      as_of_date: "2026-10-01",
      as_of_kind: "manual",
      total_facturado_actual: null,
      total_facturado: null,
      cupo_statement: 0,
      cuota_a_pagar_next_mes: 0,
      balance_statement: 0,
      cupo_en_cuotas: null,
      balance_total: null,
      ...overrides,
    });
    const point = (overrides: Partial<CcHistorialChartPoint>): CcHistorialChartPoint => ({
      month: "2026-10",
      facturado_cuotas: null,
      facturado_rest: null,
      other_streams_total: null,
      other_streams: null,
      facturado_total: null,
      cupo_en_cuotas: null,
      balance_total: null,
      ...overrides,
    });
    const merged = mergeCreditCardLedgers([
      ledgerStub({
        account_id: 1,
        billing_detail_by_month: [detailRow({ total_facturado: 1_000 })],
        historial_chart: [point({ facturado_cuotas: 800, facturado_rest: 200, facturado_total: 1_000 })],
      }),
      ledgerStub({
        account_id: 2,
        billing_detail_by_month: [detailRow({ cuota_a_pagar_next_mes: 30, projected: true })],
        historial_chart: [point({ facturado_cuotas: 30, facturado_total: 30 })],
      }),
    ]);
    expect(merged.historial_chart?.[0]).toMatchObject({
      month: "2026-10",
      facturado_cuotas: 830,
      facturado_rest: 200,
      other_streams_total: null,
      facturado_total: 1_030,
    });
  });

  it("uses statement as_of_kind when any account has a statement row", () => {
    const merged = mergeCreditCardLedgers([
      ledgerStub({
        billing_detail_by_month: [
          {
            billing_month: "2025-03",
            as_of_date: "2025-03-20",
            as_of_kind: "manual",
            total_facturado_actual: 1,
            total_facturado: 1,
            cupo_statement: 10,
            cuota_a_pagar_next_mes: 5,
            balance_statement: 15,
            cupo_en_cuotas: 12,
            balance_total: 17,
          },
        ] satisfies CcBillingDetailMonthRow[],
      }),
      ledgerStub({
        billing_detail_by_month: [
          {
            billing_month: "2025-03",
            as_of_date: "2025-03-21",
            as_of_kind: "statement",
            total_facturado_actual: 2,
            total_facturado: 2,
            cupo_statement: 20,
            cuota_a_pagar_next_mes: 8,
            balance_statement: 28,
            cupo_en_cuotas: 22,
            balance_total: 30,
          },
        ] satisfies CcBillingDetailMonthRow[],
      }),
    ]);
    const row = merged.billing_detail_by_month?.[0];
    expect(row?.as_of_kind).toBe("statement");
    expect(row?.cupo_statement).toBe(30);
    expect(row?.balance_statement).toBe(43);
    // The month frame is never the Σ of the members' own: without the group's sampler it is null.
    expect(row?.cupo_en_cuotas).toBeNull();
    expect(row?.balance_total).toBeNull();
  });

  it("adds a projected card's cuotas to a month another card has already billed", () => {
    const row = (overrides: Partial<CcBillingDetailMonthRow>): CcBillingDetailMonthRow => ({
      billing_month: "2026-10",
      as_of_date: "2026-10-01",
      as_of_kind: "manual",
      total_facturado_actual: null,
      total_facturado: null,
      cupo_statement: 0,
      cuota_a_pagar_next_mes: 0,
      balance_statement: 0,
      cupo_en_cuotas: null,
      balance_total: null,
      ...overrides,
    });
    const open = row({ total_facturado_actual: 1_000, total_facturado: 1_000, cuota_a_pagar_next_mes: 800 });
    const projected = row({ cuota_a_pagar_next_mes: 30, projected: true });
    const merged = mergeCreditCardLedgers([
      ledgerStub({ account_id: 1, billing_detail_by_month: [open] }),
      ledgerStub({ account_id: 2, billing_detail_by_month: [projected] }),
    ]).billing_detail_by_month?.[0];
    expect(merged).toMatchObject({ total_facturado: 1_030, total_facturado_actual: 1_000, cuota_a_pagar_next_mes: 830 });
    expect(merged?.projected).toBeUndefined();
    // Both only projected: nothing billed yet, the table keeps reading «≈ Σ cuotas».
    const future = mergeCreditCardLedgers([
      ledgerStub({ account_id: 1, billing_detail_by_month: [row({ cuota_a_pagar_next_mes: 800, projected: true })] }),
      ledgerStub({ account_id: 2, billing_detail_by_month: [projected] }),
    ]).billing_detail_by_month?.[0];
    expect(future).toMatchObject({ total_facturado: null, cuota_a_pagar_next_mes: 830, projected: true });
  });

  it("plots the group's «deuda en cuotas» from the month-end sampler, not the merged table column", () => {
    const detailRow = (cupo: number): CcBillingDetailMonthRow => ({
      billing_month: "2025-03",
      as_of_date: "2025-03-20",
      as_of_kind: "statement",
      total_facturado_actual: 100,
      total_facturado: 100,
      cupo_statement: cupo,
      cuota_a_pagar_next_mes: 0,
      balance_statement: 100 + cupo,
      cupo_en_cuotas: cupo + 1,
      balance_total: 100 + cupo + 1,
    });
    const ledgers = [
      ledgerStub({ account_id: 1, billing_detail_by_month: [detailRow(10)] }),
      ledgerStub({ account_id: 2, billing_detail_by_month: [detailRow(20)] }),
    ];
    const merged = mergeCreditCardLedgers(ledgers, {
      linesForMonths: (months) => new Map(months.map((m) => [m, { balance: 160, plan_debt: 45 }] as const)),
    });
    expect(merged.billing_detail_by_month?.[0]).toMatchObject({ cupo_statement: 30, balance_statement: 230 });
    expect(merged.historial_chart?.map((p) => [p.month, p.cupo_en_cuotas, p.balance_total])).toEqual([
      ["2025-03", 45, 160],
    ]);
    // The merged table row's month frame is the group's own sample — the chart point — never the
    // Σ of the members' overlaid values (11 + 21).
    expect(merged.billing_detail_by_month?.[0]).toMatchObject({ cupo_en_cuotas: 45, balance_total: 160 });
    // A pure merge (no sampler) plots the merged column and leaves the rows' month frame null.
    const plain = mergeCreditCardLedgers(ledgers);
    expect(plain.historial_chart?.[0]?.cupo_en_cuotas).toBe(30);
    expect(plain.billing_detail_by_month?.[0]).toMatchObject({ cupo_en_cuotas: null, balance_total: null });
  });
});

describe("creditCardGroupLedgerResponse", () => {
  it("returns empty ledger for mortgage-only slug", () => {
    const ledger = creditCardGroupLedgerResponse("liabilities_mortgage", "usd");
    expect(ledger.account_id).toBe(0);
    expect(ledger.totals.total_remaining_principal).toBe(0);
    expect(ledger.has_installment_ledger).toBe(false);
    expect(ledger).toMatchObject({ unit: "usd", billing_currency: "usd" });
  });

  it("in pesos merges the members' own figures; in dollars and euros each member converted before the merge", () => {
    const slug = "liabilities_credit_card";
    const today = chileCalendarTodayYmd();
    const ids = resolveCcMasterAccountIds(slug);
    const members = ids.map((id) => creditCardInstallmentsResponse(id));
    expect(members.length).toBeGreaterThan(1);
    expect(members.every((m) => m.billing_currency === "clp")).toBe(true);

    const clp = creditCardGroupLedgerResponse(slug, "clp");
    expect(clp).toMatchObject({ unit: "clp", billing_currency: "clp" });
    const rowOf = (m: (typeof members)[number], month: string) => (m.facturaciones ?? []).find((f) => f.billing_month === month);
    const sumOf = (pick: (f: CcFacturacionServedRow) => number | null, month: string) =>
      members.reduce((a, m) => {
        const row = rowOf(m, month);
        return a + (row ? (pick(row) ?? 0) : 0);
      }, 0);
    // Months every member has closed before today (each member's own close).
    const closed = clp.facturaciones!.filter((f) =>
      members.every((m) => {
        const row = rowOf(m, f.billing_month);
        return row == null || (!row.is_open_month && !row.is_next_cycle && row.close_date_iso < today);
      })
    );
    expect(closed.length).toBeGreaterThan(0);
    for (const f of closed) expect(f.facturado_total).toBe(sumOf((x) => x.facturado_total, f.billing_month));
    expect(clp.totals.total_remaining_principal).toBe(members.reduce((a, m) => a + m.totals.total_remaining_principal!, 0));

    for (const unit of ["usd", "eur"] as const) {
      const g = creditCardGroupLedgerResponse(slug, unit);
      expect(g).toMatchObject({ unit, billing_currency: unit });
      const at = (v: number, ymd: string) => roundToCurrency(convertCurrency(v, "clp", unit, ymd < today ? ymd : today, { side: "mid" })!, unit);
      // A closed facturación: each member's streams in the unit — a stream billed in the unit at its own
      // figure, any other's frame amount at the stored mid on that member's close — then summed.
      for (const f of closed) {
        const expected = members.reduce((a, m) => {
          const row = rowOf(m, f.billing_month);
          if (row?.facturado_total == null) return a;
          return row.streams.reduce(
            (b, st) => b + (st.currency === unit ? (st.facturado ?? 0) : st.billing_amount == null ? 0 : at(st.billing_amount, row.close_date_iso)),
            a
          );
        }, 0);
        const got = g.facturaciones!.find((x) => x.billing_month === f.billing_month)!;
        expect(got.facturado_total).toBeCloseTo(expected, 6);
        expect(got.facturado_total).toBe(sumInCurrency(got.streams.map((st) => st.billing_amount ?? 0), unit));
      }
      // What is ahead: today's mid.
      expect(g.totals.total_remaining_principal).toBeCloseTo(
        members.reduce((a, m) => a + at(m.totals.total_remaining_principal!, today), 0),
        6
      );
      // The same months as in pesos; the bars the Σ of the members' bars in the unit.
      expect(g.historial_chart!.map((p) => p.month)).toEqual(clp.historial_chart!.map((p) => p.month));
      expect(g.billing_detail_by_month!.map((d) => d.billing_month)).toEqual(clp.billing_detail_by_month!.map((d) => d.billing_month));
      for (const p of g.historial_chart!) {
        if (p.facturado_total == null) continue;
        expect(p.facturado_total).toBeLessThan(clp.historial_chart!.find((x) => x.month === p.month)!.facturado_total! / 100);
      }
      // The historial's saldo line on today's point is the cards' value in the unit, as Pasivos states it.
      const current = g.historial_chart!.find((p) => p.month === today.slice(0, 7));
      if (current?.balance_total != null) {
        const values = ids.map((id) => {
          const v = accountTodayValue(id);
          return v == null ? 0 : todayValueInUnit(id, v, unit)!;
        });
        expect(current.balance_total).toBeCloseTo(values.reduce((a, v) => a + v, 0), 1);
      }
    }
  });
});

describe("a group whose members bill in different currencies", () => {
  const today = chileCalendarTodayYmd();
  const closeIso = "2025-01-20";
  // The generated test person's market starts a fixed span before the day the test DB was built, so
  // it slides forward and no longer covers this close: the test owns the rate rows it converts at.
  const ownedRateTables: string[] = [];
  beforeAll(() => {
    for (const [table, column, value] of [
      ["fx_daily", "clp_per_usd", 950],
      ["eur_daily", "clp_per_eur", 1_030],
    ] as const) {
      const r = db.prepare(`INSERT OR IGNORE INTO ${table} (date, ${column}) VALUES (?, ?)`).run(closeIso, value);
      if (r.changes > 0) ownedRateTables.push(table);
    }
  });
  afterAll(() => {
    for (const table of ownedRateTables) db.prepare(`DELETE FROM ${table} WHERE date = ?`).run(closeIso);
  });
  const row = (facturado: number, otherStreams: CcFacturacionRow["facturado_other_streams"]): CcFacturacionRow => ({
    billing_month: "2025-01",
    close_date: closeIso,
    close_date_iso: closeIso,
    pay_by: null,
    pay_by_iso: null,
    pay_by_source: null,
    facturado,
    facturado_other_streams: otherStreams,
    facturado_total: facturado,
    cuota_a_pagar: facturado / 2,
    deuda_en_cuotas: null,
    is_open_month: false,
    is_provisional_close: false,
    is_next_cycle: false,
    close_date_source: "statement" as const,
    provisional_estimate_total: null,
  });
  const midClpToUsd = (v: number) => roundToCurrency(convertCurrency(v, "clp", "usd", closeIso, { side: "mid" })!, "usd");

  it("leaves the member in the unit untouched, converts the other at its close's mid and sums", () => {
    const inUnit = ledgerStub({
      account_id: 1,
      billing_currency: "usd",
      facturaciones: [served(row(300, usdOtherStream(null, null)), "usd")],
      totals: { total_remaining_principal: 1_000, next_calendar_month: null, next_calendar_month_total: null },
    });
    const peso = ledgerStub({
      account_id: 2,
      billing_currency: "clp",
      facturaciones: [served(row(900_000, usdOtherStream(null, null)), "clp")],
      totals: { total_remaining_principal: 2_000_000, next_calendar_month: null, next_calendar_month_total: null },
    });
    const merged = mergeMembersInUnit([inUnit, peso], "usd", today);
    expect(merged.billing_currency).toBe("usd");
    const f = merged.facturaciones![0]!;
    expect(f.streams).toHaveLength(1);
    expect(f.streams[0]!.facturado).toBeCloseTo(300 + midClpToUsd(900_000), 6);
    expect(f.cuota_a_pagar).toBeCloseTo(150 + midClpToUsd(450_000), 6);
    expect(f.facturado_total).toBe(f.streams[0]!.facturado);
    expect(merged.totals.total_remaining_principal).toBeCloseTo(
      1_000 + roundToCurrency(convertCurrency(2_000_000, "clp", "usd", today, { side: "mid" })!, "usd"),
      6
    );
    // The member in the unit is not converted on its way in.
    const alone = mergeMembersInUnit([inUnit, ledgerStub({ account_id: 3, billing_currency: "usd" })], "usd", today);
    expect(alone.facturaciones![0]!.streams[0]!.facturado).toBe(300);
  });

  it("adds a stream in the unit to the unit's stream at its own value, and converts any other stream's billing amount and rate", () => {
    const peso = ledgerStub({
      account_id: 2,
      billing_currency: "clp",
      facturaciones: [served(row(900_000, usdOtherStream(50, 45_000, 900)), "clp")],
    });
    const out = memberLedgerInUnit(peso, "usd", today).facturaciones![0]!;
    expect(out.streams).toHaveLength(1);
    expect(out.streams[0]).toMatchObject({ currency: "usd", rate: null });
    expect(out.streams[0]!.facturado).toBeCloseTo(midClpToUsd(900_000) + 50, 6);
    expect(out.streams[0]!.billing_amount).toBeCloseTo(midClpToUsd(900_000) + 50, 6);
    const eur = memberLedgerInUnit(peso, "eur", today).facturaciones![0]!;
    expect(eur.streams.map((st) => st.currency)).toEqual(["eur", "usd"]);
    expect(eur.streams[1]).toMatchObject({ facturado: 50 });
    expect(eur.streams[1]!.billing_amount).not.toBe(45_000);
    expect(eur.streams[1]!.rate).not.toBe(900);
    // The row's totals are its streams' sum in the unit: a dollar-billed amount shown in dollars is its dollars.
    expect(out.facturado_total).toBe(out.streams[0]!.billing_amount);
    expect(eur.facturado_total).toBe(sumInCurrency([eur.streams[0]!.billing_amount!, eur.streams[1]!.billing_amount!], "eur"));
  });

  it("a dollar stream with cuotas and «deuda en cuotas» counts its own dollars in the row's totals in dollars", () => {
    // 900.000 pesos of which 300.000 cuotas and 1.000.000 owed in pesos; US$50 billed at 900 of which US$20 cuotas and US$100 owed (90.000 in the frame).
    const base = row(900_000, usdOtherStream(50, 45_000, 900));
    const served1: CcFacturacionServedRow = {
      ...served({ ...base, facturado_total: 945_000, cuota_a_pagar: 318_000, deuda_en_cuotas: 1_090_000 }, "clp"),
      streams: [
        { currency: "clp", facturado: 900_000, cuota_a_pagar: 300_000, deuda_en_cuotas: 1_000_000, billing_amount: 900_000, rate: null, rate_source: null },
        { currency: "usd", facturado: 50, cuota_a_pagar: 20, deuda_en_cuotas: 100, billing_amount: 45_000, rate: 900, rate_source: "paid" },
      ],
    };
    const out = memberLedgerInUnit(ledgerStub({ account_id: 2, billing_currency: "clp", facturaciones: [served1] }), "usd", today).facturaciones![0]!;
    expect(out.streams).toHaveLength(1);
    expect(out.streams[0]).toMatchObject({
      currency: "usd",
      facturado: sumInCurrency([midClpToUsd(900_000), 50], "usd"),
      cuota_a_pagar: sumInCurrency([midClpToUsd(300_000), 20], "usd"),
      deuda_en_cuotas: sumInCurrency([midClpToUsd(1_000_000), 100], "usd"),
    });
    expect(out.facturado_total).toBe(out.streams[0]!.billing_amount);
    expect(out.cuota_a_pagar).toBe(out.streams[0]!.cuota_a_pagar);
    expect(out.deuda_en_cuotas).toBe(out.streams[0]!.deuda_en_cuotas);
    // In euros the dollar stream keeps its dollars, and the row counts its frame amounts at the mid.
    const eur = memberLedgerInUnit(ledgerStub({ account_id: 2, billing_currency: "clp", facturaciones: [served1] }), "eur", today).facturaciones![0]!;
    const midClpToEur = (v: number) => roundToCurrency(convertCurrency(v, "clp", "eur", closeIso, { side: "mid" })!, "eur");
    expect(eur.facturado_total).toBe(sumInCurrency([midClpToEur(900_000), midClpToEur(45_000)], "eur"));
    expect(eur.cuota_a_pagar).toBe(sumInCurrency([midClpToEur(300_000), midClpToEur(18_000)], "eur"));
    expect(eur.deuda_en_cuotas).toBe(sumInCurrency([midClpToEur(1_000_000), midClpToEur(90_000)], "eur"));
  });
});
