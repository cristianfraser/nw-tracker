import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "./db.js";
import { toMinorIn } from "./displayUnits.js";
import { clearAggregationCache } from "./cacheRegistry.js";
import { buildBillingDetailByMonth, buildFacturaciones } from "./ccBillingViews.js";
import { facturacionStreamRates, streamDebtPaymentsForAccount, streamPaymentLineFrameResolver, type StreamDebtPayment } from "./ccFacturacionStreamRate.js";
import { relinkCcTraspasoDeudaLinksForAccount } from "./ccTraspasoDeudaLinks.js";
import { buildCcExpenseLines } from "./flowsExpenses.js";
import { storedPairRate } from "./rates.js";
import { facturadoOtherStreamIn } from "./ccBillingViews.js";
import { listCcPaymentEvidenceRows } from "./ccPaymentMirrorEvidence.js";
import { normalizedPostCloseLines } from "./ccBillingBalances.js";
import { openWebPasteSourcePdf } from "./cards/openWebPasteSource.js";

describe("facturacionStreamRates", () => {
  const rows = [
    { billing_month: "2026-07", close_date_iso: "2026-07-23", pay_by_iso: "2026-08-10" },
    { billing_month: "2026-08", close_date_iso: "2026-08-25", pay_by_iso: "2026-09-09" },
    { billing_month: "2026-09", close_date_iso: "2026-09-24", pay_by_iso: "2026-10-09" },
  ];
  /** A peso-frame dollar payment: the pesos that left and the dollars it paid. */
  const pay = (date_iso: string, clp: number, amount: number): StreamDebtPayment => ({
    date_iso,
    amount,
    paid: { amount: clp, currency: "clp" },
  });
  const rates = (payments: StreamDebtPayment[], todayYmd = "2026-09-26") => {
    let liveCalls = 0;
    const out = facturacionStreamRates(rows, payments, {
      frame: "clp",
      todayYmd,
      payByRate: (payByIso) => (payByIso === "2026-08-10" ? 930 : 940),
      liveRate: () => {
        liveCalls += 1;
        return 950;
      },
    });
    return { out, liveCalls };
  };

  it("uses the weighted rate of the payments made after the close, up to the next close", () => {
    const { out } = rates([
      pay("2026-09-08", 400_000, 400),
      pay("2026-09-20", 190_000, 200),
    ]);
    expect(out.get("2026-08")).toEqual({ frame_per_unit: 590_000 / 600, source: "paid", paid_amount: 600 });
  });

  it("a payment on a close day pays the previous facturación", () => {
    const { out } = rates([pay("2026-08-25", 93_000, 100)]);
    expect(out.get("2026-07")).toEqual({ frame_per_unit: 930, source: "paid", paid_amount: 100 });
    expect(out.get("2026-08")?.source).toBe("pay_by");
  });

  it("without payments: the pay-by rate once the pay-by passed, today's rate until then (the pay-by day included)", () => {
    const { out, liveCalls } = rates([]);
    expect(out.get("2026-07")).toEqual({ frame_per_unit: 930, source: "pay_by", paid_amount: 0 });
    expect(out.get("2026-08")).toEqual({ frame_per_unit: 940, source: "pay_by", paid_amount: 0 });
    expect(out.get("2026-09")).toEqual({ frame_per_unit: 950, source: "live", paid_amount: 0 });
    expect(liveCalls).toBe(1);
    expect(rates([], "2026-09-09").out.get("2026-08")?.source).toBe("live");
  });

  it("refuses two facturaciones on one close", () => {
    expect(() =>
      facturacionStreamRates(
        [rows[0]!, { ...rows[1]!, close_date_iso: "2026-07-23" }],
        [],
        { frame: "clp", todayYmd: "2026-09-26", payByRate: () => 1, liveRate: () => 1 }
      )
    ).toThrow(/share the close/);
  });

  describe("in a dollar frame with a euro side", () => {
    const eurRates = (payments: StreamDebtPayment[], todayYmd = "2026-09-26") =>
      facturacionStreamRates(rows, payments, {
        frame: "usd",
        todayYmd,
        payByRate: (payByIso) => (payByIso === "2026-08-10" ? 1.08 : 1.09),
        liveRate: () => 1.1,
      });

    it("a payment that left in dollars gives the facturación its paid rate, in dollars per euro", () => {
      const out = eurRates([{ date_iso: "2026-09-08", amount: 400, paid: { amount: 444, currency: "usd" } }]);
      expect(out.get("2026-08")).toEqual({ frame_per_unit: 444 / 400, source: "paid", paid_amount: 400 });
    });

    it("a payment from a euro cash account states no rate: the day's rate applies (pay-by, then live)", () => {
      const out = eurRates([{ date_iso: "2026-09-08", amount: 400, paid: { amount: 400, currency: "eur" } }]);
      expect(out.get("2026-08")).toEqual({ frame_per_unit: 1.09, source: "pay_by", paid_amount: 0 });
      expect(eurRates([{ date_iso: "2026-09-08", amount: 400, paid: { amount: 400, currency: "eur" } }], "2026-09-09").get("2026-08")).toEqual({
        frame_per_unit: 1.1,
        source: "live",
        paid_amount: 0,
      });
    });

    it("euros bought with pesos (`streamDebtPaymentsForAccount` lists them, `paid` in pesos) give no rate into the dollar frame", () => {
      const out = eurRates([{ date_iso: "2026-07-30", amount: 100, paid: { amount: 108_000, currency: "clp" } }]);
      expect(out.get("2026-07")).toEqual({ frame_per_unit: 1.08, source: "pay_by", paid_amount: 0 });
      expect(out.get("2026-09")).toEqual({ frame_per_unit: 1.1, source: "live", paid_amount: 0 });
    });
  });
});

/**
 * Synthetic card with dollars on July (paid by nothing on file), August (paid by a divisas
 * purchase after its close) and September (closed, not paid yet): each facturación's row and its
 * expense lines show the same rate, while the detalle keeps the debt frame (pay-by − 1).
 */
describe("facturación dollars at the rate actually paid", () => {
  let accountId = 0;
  let checkingId = 0;
  const LAST4 = "9922";

  function insertStatement(date: string, from: string, to: string, currency: "clp" | "usd", monto: number, payBy: string) {
    return Number(
      db
        .prepare(
          `INSERT INTO cc_statements (
             account_id, card_group, source_pdf, statement_date, period_from, period_to,
             card_last4, layout, currency, monto_facturado_minor, pay_by
           ) VALUES (?, 'santander', ?, ?, ?, ?, ?, 'compact', ?, ?, ?)`
        )
        .run(accountId, `vitest-usd-rate ${date} ${currency}.pdf`, date, from, to, LAST4, currency, toMinorIn(monto, currency), payBy)
          .lastInsertRowid
    );
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-09-26T15:00:00Z"));
    const bucket = db
      .prepare(`SELECT id FROM asset_groups WHERE slug IN ('credit_card', 'credit_cards__credit_card') LIMIT 1`)
      .get() as { id: number };
    const importKey = `credit_card_master|santander|vitest-usd-rate-${LAST4}`;
    accountId = Number(
      db
        .prepare(`INSERT INTO accounts (asset_group_id, name, notes, import_key) VALUES (?, 'Vitest · usd rate', ?, ?)`)
        .run(bucket.id, importKey, importKey).lastInsertRowid
    );
    checkingId = Number(
      db
        .prepare(`INSERT INTO accounts (asset_group_id, name, notes, import_key) VALUES (?, 'Vitest · usd rate checking', 'vitest-usd-rate-checking', 'vitest-usd-rate-checking')`)
        .run(bucket.id).lastInsertRowid
    );
    db.prepare(
      `INSERT INTO credit_card_account_config (account_id, billing_cycle_start_day, billing_cycle_end_day, card_last4, issuer)
       VALUES (?, 21, 20, ?, 'santander')`
    ).run(accountId, LAST4);
    insertStatement("23/07/2026", "23/06/2026", "23/07/2026", "clp", 100_000, "10/08/2026");
    insertStatement("23/07/2026", "23/06/2026", "23/07/2026", "usd", 698.2, "10/08/2026");
    insertStatement("25/08/2026", "23/07/2026", "25/08/2026", "clp", 200_000, "09/09/2026");
    const augustUsd = insertStatement("25/08/2026", "23/07/2026", "25/08/2026", "usd", 412.35, "09/09/2026");
    insertStatement("24/09/2026", "25/08/2026", "24/09/2026", "clp", 300_000, "09/10/2026");
    insertStatement("24/09/2026", "25/08/2026", "24/09/2026", "usd", 1188.93, "09/10/2026");
    db.prepare(
      `INSERT INTO cc_statement_lines (statement_id, transaction_date, merchant, amount_minor, currency, installment_flag, dedupe_key, raw_line)
       VALUES (?, '10/08/2026', 'VITEST USD SHOP', 10000, 'usd', 0, 'vitest-usd-rate-shop', 'vitest')`
    ).run(augustUsd);
    // The August dollars, bought and credited on 2026-09-08 at 950,00 CLP/USD.
    db.prepare(
      `INSERT INTO movements (from_account_id, to_account_id, amount_minor, currency, counter_amount_minor, counter_currency, occurred_on, note, flow_kind)
       VALUES (?, ?, 391733, 'clp', 41235, 'usd', '2026-09-08', 'vitest-usd-rate-divisas', 'pago_tarjeta')`
    ).run(checkingId, accountId);
    clearAggregationCache();
  });

  afterEach(() => {
    vi.useRealTimers();
    db.prepare(`DELETE FROM movements WHERE from_account_id = ? OR to_account_id = ?`).run(checkingId, accountId);
    db.prepare(`DELETE FROM cc_billing_month_metrics WHERE account_id = ?`).run(accountId);
    db.prepare(`DELETE FROM cc_statements WHERE account_id = ?`).run(accountId);
    db.prepare(`DELETE FROM credit_card_account_config WHERE account_id = ?`).run(accountId);
    db.prepare(`DELETE FROM accounts WHERE id IN (?, ?)`).run(accountId, checkingId);
    clearAggregationCache();
  });

  it("reads the divisas purchase as a dollar debt payment", () => {
    expect(streamDebtPaymentsForAccount(accountId, "usd")).toEqual([{ date_iso: "2026-09-08", amount: 412.35, paid: { amount: 391733, currency: "clp" } }]);
  });

  it("each facturación's row shows its dollars at its own rate", () => {
    const byMonth = new Map(buildFacturaciones(accountId, []).map((f) => [f.billing_month, f]));
    const august = byMonth.get("2026-08")!;
    expect(facturadoOtherStreamIn(august, "usd")!.rate_source).toBe("paid");
    expect(facturadoOtherStreamIn(august, "usd")!.billing_amount).toBe(391733);
    expect(august.facturado_total).toBe(200_000 + 391733);

    const july = byMonth.get("2026-07")!;
    const julyRate = storedPairRate("usd", "clp", "2026-08-09")!.mid;
    expect(facturadoOtherStreamIn(july, "usd")!.rate_source).toBe("pay_by");
    expect(facturadoOtherStreamIn(july, "usd")!.billing_amount).toBe(Math.round(698.2 * julyRate));

    const september = byMonth.get("2026-09")!;
    expect(facturadoOtherStreamIn(september, "usd")!.rate_source).toBe("live");
    expect(facturadoOtherStreamIn(september, "usd")!.billing_amount).toBe(Math.round(1188.93 * facturadoOtherStreamIn(september, "usd")!.rate!));
  });

  it("the expense lines of a facturación use the rate its row shows", () => {
    const line = buildCcExpenseLines([accountId]).find((l) => l.merchant === "VITEST USD SHOP");
    expect(line?.amount_clp).toBe(Math.round(100 * (391733 / 412.35)));
  });

  it("the detalle keeps valuing the debt at pay-by − 1", () => {
    const august = buildBillingDetailByMonth(accountId, []).find((r) => r.billing_month === "2026-08");
    const debtRate = storedPairRate("usd", "clp", "2026-09-08")!.mid;
    expect(august?.total_facturado).toBe(200_000 + Math.round(412.35 * debtRate));
  });
});

/**
 * Synthetic card whose dollar payments are printed on the statement after the facturación they pay:
 * July's US$xxx is paid on the August statement by two divisas purchases paired with their ABONO DE
 * DIVISAS lines and a traspaso de deuda; August's US$xxx by a divisas purchase on 2026-09-08 whose
 * ABONO DE DIVISAS on the September statement carries no pairing. September (US$xxx) is unpaid.
 */
describe("dollar payment lines show the pesos actually paid for them", () => {
  let accountId = 0;
  let checkingId = 0;
  const LAST4 = "9924";
  const statementIds: Record<string, number> = {};

  function insertStatement(date: string, from: string, to: string, currency: "clp" | "usd", monto: number, payBy: string) {
    const id = Number(
      db
        .prepare(
          `INSERT INTO cc_statements (
             account_id, card_group, source_pdf, statement_date, period_from, period_to,
             card_last4, layout, currency, monto_facturado_minor, pay_by
           ) VALUES (?, 'santander', ?, ?, ?, ?, ?, 'compact', ?, ?, ?)`
        )
        .run(accountId, `vitest-usd-payment ${date} ${currency}.pdf`, date, from, to, LAST4, currency, toMinorIn(monto, currency), payBy)
          .lastInsertRowid
    );
    statementIds[`${date} ${currency}`] = id;
    return id;
  }

  function insertLine(statement: string, date: string, merchant: string, amount: { clp?: number; usd?: number }): number {
    return Number(
      db
        .prepare(
          `INSERT INTO cc_statement_lines (statement_id, transaction_date, merchant, amount_minor, currency, installment_flag, dedupe_key, raw_line)
           VALUES (?, ?, ?, ?, ?, 0, ?, 'vitest')`
        )
        .run(
          statementIds[statement],
          date,
          merchant,
          amount.usd != null ? toMinorIn(amount.usd, "usd") : (amount.clp ?? 0),
          amount.usd != null ? "usd" : "clp",
          `vitest-usd-payment|${statement}|${merchant}|${date}|${amount.clp ?? amount.usd}`
        ).lastInsertRowid
    );
  }

  /** A divisas purchase checking → card; `pairedLineId` pairs it with its ABONO DE DIVISAS line. */
  function insertDivisas(date: string, clp: number, usd: number, pairedLineId: number | null): number {
    const id = Number(
      db
        .prepare(
          `INSERT INTO movements (from_account_id, to_account_id, amount_minor, currency, counter_amount_minor, counter_currency, occurred_on, note, flow_kind)
           VALUES (?, ?, ?, 'clp', ?, 'usd', ?, 'vitest-usd-payment-divisas', 'pago_tarjeta')`
        )
        .run(checkingId, accountId, clp, Math.round(usd * 100), date).lastInsertRowid
    );
    if (pairedLineId != null) pair(id, pairedLineId, date, clp);
    return id;
  }

  function pair(transferId: number, lineId: number, date: string, clp: number): void {
    db.prepare(
      `INSERT INTO movement_mirror_merges (
         transfer_movement_id, out_movement_id, out_occurred_on, out_amount_minor, out_currency,
         in_statement_line_id, in_occurred_on, in_amount_minor, in_currency
       ) VALUES (?, ?, ?, ?, 'clp', ?, ?, ?, 'clp')`
    ).run(transferId, transferId, date, -clp, lineId, date, -clp);
  }

  const lineIds: Record<string, number> = {};

  function linesById() {
    return new Map(buildCcExpenseLines([accountId]).map((l) => [l.statement_line_id, l]));
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-09-26T15:00:00Z"));
    const bucket = db
      .prepare(`SELECT id FROM asset_groups WHERE slug IN ('credit_card', 'credit_cards__credit_card') LIMIT 1`)
      .get() as { id: number };
    const importKey = `credit_card_master|santander|vitest-usd-payment-${LAST4}`;
    accountId = Number(
      db
        .prepare(`INSERT INTO accounts (asset_group_id, name, notes, import_key) VALUES (?, 'Vitest · usd payment', ?, ?)`)
        .run(bucket.id, importKey, importKey).lastInsertRowid
    );
    checkingId = Number(
      db
        .prepare(`INSERT INTO accounts (asset_group_id, name, notes, import_key) VALUES (?, 'Vitest · usd payment checking', 'vitest-usd-payment-checking', 'vitest-usd-payment-checking')`)
        .run(bucket.id).lastInsertRowid
    );
    db.prepare(
      `INSERT INTO credit_card_account_config (account_id, billing_cycle_start_day, billing_cycle_end_day, card_last4, issuer)
       VALUES (?, 21, 20, ?, 'santander')`
    ).run(accountId, LAST4);
    insertStatement("23/07/2026", "23/06/2026", "23/07/2026", "clp", 100_000, "10/08/2026");
    insertStatement("23/07/2026", "23/06/2026", "23/07/2026", "usd", 700, "10/08/2026");
    insertStatement("25/08/2026", "23/07/2026", "25/08/2026", "clp", 486_000, "09/09/2026");
    insertStatement("25/08/2026", "23/07/2026", "25/08/2026", "usd", 500, "09/09/2026");
    insertStatement("24/09/2026", "25/08/2026", "24/09/2026", "clp", 300_000, "09/10/2026");
    insertStatement("24/09/2026", "25/08/2026", "24/09/2026", "usd", 100, "09/10/2026");

    // August's own charges (its CLP header 4xx.xxx = traspaso cargo + shop; its US$xxx = the shop).
    lineIds.traspasoClp = insertLine("25/08/2026 clp", "09/08/2026", "TRASPASO A DEUDA NACIONAL", { clp: 192_000 });
    lineIds.augustShopClp = insertLine("25/08/2026 clp", "12/08/2026", "VITEST CLP SHOP", { clp: 294_000 });
    lineIds.augustShopUsd = insertLine("25/08/2026 usd", "10/08/2026", "VITEST USD SHOP", { usd: 500 });
    // July's US$700, paid after its close: 400 + 100 by divisas, 200 moved to the peso side.
    lineIds.abonoPaired = insertLine("25/08/2026 usd", "07/08/2026", "ABONO DE DIVISAS", { usd: -400 });
    lineIds.abonoSecond = insertLine("25/08/2026 usd", "15/08/2026", "ABONO DE DIVISAS", { usd: -100 });
    lineIds.traspasoUsd = insertLine("25/08/2026 usd", "09/08/2026", "TRASPASO DE DEUDA INTERNACIONAL", { usd: -200 });
    // September: its own charge and credit, and the (unpaired) payment of August's dollars.
    lineIds.septemberShopUsd = insertLine("24/09/2026 usd", "10/09/2026", "VITEST USD SHOP 2", { usd: 100 });
    lineIds.septemberNota = insertLine("24/09/2026 usd", "12/09/2026", "NOTA DE CREDITO", { usd: -20 });
    lineIds.abonoUnpaired = insertLine("24/09/2026 usd", "08/09/2026", "ABONO DE DIVISAS", { usd: -500 });

    insertDivisas("2026-08-07", 372_000, 400, lineIds.abonoPaired);
    insertDivisas("2026-08-15", 95_000, 100, lineIds.abonoSecond);
    insertDivisas("2026-09-08", 470_000, 500, null);
    relinkCcTraspasoDeudaLinksForAccount(accountId);
    clearAggregationCache();
  });

  afterEach(() => {
    vi.useRealTimers();
    db.prepare(`DELETE FROM movements WHERE from_account_id = ? OR to_account_id = ?`).run(checkingId, accountId);
    db.prepare(`DELETE FROM cc_traspaso_deuda_links WHERE account_id = ?`).run(accountId);
    db.prepare(`DELETE FROM cc_billing_month_metrics WHERE account_id = ?`).run(accountId);
    db.prepare(`DELETE FROM cc_statements WHERE account_id = ?`).run(accountId);
    db.prepare(`DELETE FROM credit_card_account_config WHERE account_id = ?`).run(accountId);
    db.prepare(`DELETE FROM accounts WHERE id IN (?, ?)`).run(accountId, checkingId);
    for (const k of Object.keys(lineIds)) delete lineIds[k];
    for (const k of Object.keys(statementIds)) delete statementIds[k];
    clearAggregationCache();
  });

  it("a divisas purchase paired with the line's payment: its pesos", () => {
    const lines = linesById();
    expect(lines.get(lineIds.abonoPaired!)?.amount_clp).toBe(-372_000);
    expect(lines.get(lineIds.abonoSecond!)?.amount_clp).toBe(-95_000);
  });

  it("a pairing reaches its payment's line whatever statement row it recorded", () => {
    // A re-import replaces the statement's rows: the payment comes back as a new line, and the
    // recorded id can come back as another line (cc_statement_lines has no AUTOINCREMENT).
    const recordedId = lineIds.abonoPaired!;
    db.prepare(`DELETE FROM cc_statement_lines WHERE id = ?`).run(recordedId);
    const reimported = insertLine("25/08/2026 usd", "07/08/2026", "ABONO DE DIVISAS", { usd: -400 });
    db.prepare(
      `INSERT INTO cc_statement_lines (id, statement_id, transaction_date, merchant, amount_minor, currency, installment_flag, dedupe_key, raw_line)
       VALUES (?, ?, '20/08/2026', 'ABONO DE DIVISAS', -5000, 'usd', 0, 'vitest-usd-payment|reused-id', 'vitest')`
    ).run(recordedId, statementIds["25/08/2026 usd"]);
    clearAggregationCache();
    const july = buildFacturaciones(accountId, []).find((f) => f.billing_month === "2026-07")!;
    const lines = linesById();
    expect(reimported).not.toBe(recordedId);
    expect(lines.get(reimported)?.amount_clp).toBe(-372_000);
    // The row now under the recorded id is another payment: its facturación's rate, not the pairing.
    expect(lines.get(recordedId)?.amount_clp).toBe(Math.round(-50 * facturadoOtherStreamIn(july, "usd")!.rate!));
  });

  it("a dollar statement's header repeating its ABONO DE DIVISAS line is that line's payment, on its date or another", () => {
    const usdPayments = () =>
      listCcPaymentEvidenceRows(accountId).filter((r) => r.currency === "usd" && r.amount === 400).map((r) => [r.kind, r.id, r.pago_iso]);
    const headerEntries = () => normalizedPostCloseLines(accountId).filter((e) => e.key.startsWith("hdr-pago|usd|"));
    for (const printedOn of ["2026-08-07", "2026-08-08"]) {
      db.prepare(`UPDATE cc_statements SET monto_pagado_anterior_minor = -40000, monto_pagado_anterior_date = ? WHERE id = ?`).run(
        printedOn,
        statementIds["25/08/2026 usd"]
      );
      clearAggregationCache();
      // One evidence row, the line's; the pairing still finds it; the owed walk counts it once.
      expect(usdPayments()).toEqual([["line", lineIds.abonoPaired, "2026-08-07"]]);
      expect(linesById().get(lineIds.abonoPaired!)?.amount_clp).toBe(-372_000);
      expect(headerEntries()).toEqual([]);
    }
  });

  it("a header row is never keyed as a line: a statement id equal to a line id takes no pairing to that line", () => {
    // October's dollar bucket, under the id of September's unpaired ABONO line, prints a header
    // payment of US$30 on 2026-09-05 that a divisas purchase converted.
    const collidingId = lineIds.abonoUnpaired!;
    expect(db.prepare(`SELECT id FROM cc_statements WHERE id = ?`).get(collidingId)).toBeUndefined();
    db.prepare(
      `INSERT INTO cc_statements (id, account_id, card_group, source_pdf, statement_date, card_last4, layout, currency,
         monto_pagado_anterior_minor, monto_pagado_anterior_date)
       VALUES (?, ?, 'santander', ?, '20/10/2026', ?, 'compact', 'usd', -3000, '2026-09-05')`
    ).run(collidingId, accountId, openWebPasteSourcePdf("2026-10", "usd"), LAST4);
    insertDivisas("2026-09-05", 28_000, 30, lineIds.septemberShopUsd!);
    clearAggregationCache();
    const header = listCcPaymentEvidenceRows(accountId).find((r) => r.kind === "header" && r.currency === "usd");
    expect(header).toMatchObject({ id: collidingId, amount: 30, pago_iso: "2026-09-05" });
    // The ABONO line under that id still shows the rate of the facturación it paid (August's), not the header's pesos.
    const august = buildFacturaciones(accountId, []).find((f) => f.billing_month === "2026-08")!;
    const abono = linesById().get(collidingId)!;
    expect(abono.amount_clp).not.toBe(-28_000);
    expect(abono.amount_clp).toBe(-facturadoOtherStreamIn(august, "usd")!.billing_amount!);
  });

  it("a traspaso de deuda's USD leg: minus its CLP leg", () => {
    const lines = linesById();
    expect(lines.get(lineIds.traspasoUsd!)?.amount_clp).toBe(-192_000);
    expect(lines.get(lineIds.traspasoClp!)?.amount_clp).toBe(192_000);
  });

  it("a traspaso leg keeps its own pesos beside a paired abono of the same day and dollars", () => {
    const abono = insertLine("25/08/2026 usd", "09/08/2026", "ABONO DE DIVISAS", { usd: -200 });
    insertDivisas("2026-08-09", 186_000, 200, abono);
    clearAggregationCache();
    const lines = linesById();
    expect(lines.get(abono)?.amount_clp).toBe(-186_000);
    expect(lines.get(lineIds.traspasoUsd!)?.amount_clp).toBe(-192_000);
  });

  it("otherwise the rate of the facturación it paid, not of the one whose statement prints it", () => {
    const byMonth = new Map(buildFacturaciones(accountId, []).map((f) => [f.billing_month, f]));
    const august = byMonth.get("2026-08")!;
    expect(facturadoOtherStreamIn(august, "usd")!.rate_source).toBe("paid");
    const september = byMonth.get("2026-09")!;
    expect(facturadoOtherStreamIn(september, "usd")!.rate_source).toBe("live");
    expect(facturadoOtherStreamIn(september, "usd")!.rate).not.toBe(940);
    const abono = linesById().get(lineIds.abonoUnpaired!)!;
    expect(abono.billing_month).toBe("2026-09");
    // What August's row shows was paid for its dollars.
    expect(abono.amount_clp).toBe(-facturadoOtherStreamIn(august, "usd")!.billing_amount!);
    expect(abono.amount_clp).toBe(-470_000);
  });

  it("a payment on a close day pays the facturación that closed before it", () => {
    const closeDay = insertLine("24/09/2026 usd", "25/08/2026", "ABONO DE DIVISAS", { usd: -10 });
    const july = buildFacturaciones(accountId, []).find((f) => f.billing_month === "2026-07")!;
    expect(facturadoOtherStreamIn(july, "usd")!.rate).toBe((372_000 + 95_000 + 192_000) / 700);
    expect(linesById().get(closeDay)?.amount_clp).toBe(Math.round(-10 * facturadoOtherStreamIn(july, "usd")!.rate!));
  });

  it("a divisas payment made on a close day and credited after it pays the facturación of its credit day, as its line does", () => {
    const line = insertLine("25/08/2026 usd", "24/07/2026", "ABONO DE DIVISAS", { usd: -50 });
    const payment = insertDivisas("2026-07-24", 46_500, 50, line);
    clearAggregationCache();
    const julyRate = () => facturadoOtherStreamIn(buildFacturaciones(accountId, []).find((f) => f.billing_month === "2026-07")!, "usd")!.rate;
    const rate = (372_000 + 95_000 + 192_000 + 46_500) / 750;
    expect(julyRate()).toBe(rate);
    // Its receipt says the money left on 07-23, the day July closed.
    db.prepare(`UPDATE movements SET occurred_on = '2026-07-23' WHERE id = ?`).run(payment);
    clearAggregationCache();
    expect(julyRate()).toBe(rate);
  });

  it("charges and credits that are not payments keep their facturación's rate, and the rows add up", () => {
    const byMonth = new Map(buildFacturaciones(accountId, []).map((f) => [f.billing_month, f]));
    const septemberRate = facturadoOtherStreamIn(byMonth.get("2026-09")!, "usd")!.rate!;
    const lines = linesById();
    expect(lines.get(lineIds.septemberNota!)?.amount_clp).toBe(Math.round(-20 * septemberRate));
    expect(lines.get(lineIds.septemberShopUsd!)?.amount_clp).toBe(Math.round(100 * septemberRate));
    expect(lines.get(lineIds.augustShopUsd!)?.amount_clp).toBe(500 * 940);
    // August's charges are its row; the payments it prints settle July, outside the row.
    const augustCharges = [...lines.values()]
      .filter((l) => l.billing_month === "2026-08" && l.amount_clp > 0)
      .reduce((s, l) => s + l.amount_clp, 0);
    expect(augustCharges).toBe(byMonth.get("2026-08")!.facturado_total);
  });

  it("a payment of a facturación that is not on file keeps its own day's rate, and says so", () => {
    const early = insertLine("23/07/2026 usd", "10/07/2026", "ABONO DE DIVISAS", { usd: -10 });
    const line = linesById().get(early)!;
    expect(line.clp_rate_source).toBe("day");
    expect(line.amount_clp).toBe(Math.round(-10 * storedPairRate("usd", "clp", "2026-07-10")!.mid));
  });

  it("a payment made after a missing month's close does not borrow the rate of the facturación before it", () => {
    const facturaciones = [
      { billing_month: "2026-05", close_date_iso: "2026-05-23", pay_by_iso: "2026-06-10" },
      { billing_month: "2026-07", close_date_iso: "2026-07-23", pay_by_iso: "2026-08-10" },
    ];
    const resolve = streamPaymentLineFrameResolver(accountId, "usd", facturaciones, () => 1_000);
    // June's close is not on file: before it, May was being paid; after it, June.
    expect(resolve({ statement_line_id: -1, date_iso: "2026-06-05", amount: -10 })).toEqual({ value: -10_000, rate_source: "paid" });
    expect(resolve({ statement_line_id: -1, date_iso: "2026-07-05", amount: -10 }).rate_source).toBe("day");
    expect(resolve({ statement_line_id: -1, date_iso: "2026-08-05", amount: -10 })).toEqual({ value: -10_000, rate_source: "paid" });
    // Nor does it give that one its paid rate.
    const paidOn = (date_iso: string) => ({ date_iso, amount: 10, paid: { amount: 9_000, currency: "clp" } });
    const rateOfMay = (date: string) =>
      facturacionStreamRates(facturaciones, [paidOn(date)], { frame: "clp", todayYmd: "2026-12-01", payByRate: () => 1_000, liveRate: () => 1_100 }).get("2026-05");
    expect(rateOfMay("2026-07-05")).toMatchObject({ source: "pay_by" });
    expect(rateOfMay("2026-06-05")).toMatchObject({ source: "paid", frame_per_unit: 900 });
  });
});
