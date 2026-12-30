import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "./db.js";
import { toMinorIn } from "./displayUnits.js";
import { cardStreams } from "./cards/cardCurrencies.js";
import { createTempCardMaster, deleteTempCardMaster } from "./test/tempCardMaster.js";
import {
  debtFrameFxDateIso,
  normalizedPostCloseLines,
  postCloseNativeAdjustment,
  openCycleChargesByStream,
  openFacturacionCredits,
  streamStatementFacturado,
} from "./ccBillingBalances.js";
import { debtFrameAmount, debtFramePerUnit } from "./ccLineFrameAmount.js";
import { listCcStatementsForAccount } from "./ccStatementsDb.js";
import { buildBillingDetailByMonthWithOwed, buildFacturaciones, facturadoOtherStreamIn } from "./ccBillingViews.js";
import { cardPayments, upcomingPaymentRows } from "./dashboardCcUpcomingPayments.js";
import { ccOwedByCurrency, owedStreamIn } from "./ccOwedByCurrency.js";
import { openWebPasteSourcePdf } from "./cards/openWebPasteSource.js";
import { insertLines } from "./cards/lineWrites.js";
import type { CcListingLine } from "./ccWebPasteParse.js";
import { clearAggregationCache } from "./cacheRegistry.js";
import { listStreamPaymentEventsForAccount } from "./ccCuotaRetirement.js";
import { listCcPaymentEvidenceRows } from "./ccPaymentMirrorEvidence.js";
import { headerPaymentEvents } from "./cards/headerPayments.js";
import { roundToCurrency } from "./displayUnits.js";

/**
 * One statement model per card currency (docs/history/card-statement-streams-plan.md S2): a card's streams,
 * a statement's facturado by one rule in every stream, the open month per stream and the one reader
 * of header payments. Every card here is a temporary master of its own.
 */

function streamIn(accountId: number, currency: string) {
  const stream = cardStreams(accountId).find((s) => s.currency === currency);
  if (!stream) throw new Error(`Account ${accountId}: the card has no ${currency.toUpperCase()} stream`);
  return stream;
}

const LAST4 = "7402";
const KEY = "vitest-statement-streams";

function insertStatement(
  accountId: number,
  opts: { source: string; date: string; from: string; to: string; currency: string; monto?: number | null; pagado?: number | null; pagadoOn?: string | null }
): number {
  return Number(
    db
      .prepare(
        `INSERT INTO cc_statements (
           account_id, card_group, source_pdf, statement_date, period_from, period_to,
           card_last4, layout, currency, monto_facturado_minor, monto_pagado_anterior_minor, monto_pagado_anterior_date
         ) VALUES (?, 'santander', ?, ?, ?, ?, ?, 'compact', ?, ?, ?, ?)`
      )
      .run(
        accountId,
        opts.source,
        opts.date,
        opts.from,
        opts.to,
        LAST4,
        opts.currency,
        opts.monto == null ? null : toMinorIn(opts.monto, opts.currency),
        opts.pagado == null ? null : toMinorIn(opts.pagado, opts.currency),
        opts.pagadoOn ?? null
      ).lastInsertRowid
  );
}

function insertLine(statementId: number, line: { date: string; merchant: string; amount: number; currency: string }): number {
  return Number(
    db
      .prepare(
        `INSERT INTO cc_statement_lines (
           statement_id, transaction_date, merchant, amount_minor, currency, installment_flag, dedupe_key, raw_line
         ) VALUES (?, ?, ?, ?, ?, 0, ?, 'vitest')`
      )
      .run(statementId, line.date, line.merchant, toMinorIn(line.amount, line.currency), line.currency, `${KEY}-${statementId}-${line.merchant}-${line.date}`)
      .lastInsertRowid
  );
}

function statementRow(accountId: number, id: number) {
  const st = listCcStatementsForAccount(accountId).find((s) => s.id === id);
  if (!st) throw new Error(`statement ${id} is not on account ${accountId}`);
  return st;
}

describe("cardStreams", () => {
  const made: number[] = [];
  afterEach(() => {
    while (made.length) deleteTempCardMaster(made.pop()!);
  });
  const card = (issuer: "santander" | "lonestar" | "euronova" | "atlantic", n: number) => {
    const id = createTempCardMaster({ issuer, last4: `74${10 + n}`, key: `${KEY}-${issuer}` });
    made.push(id);
    return id;
  };
  const shape = (id: number) => cardStreams(id).map((s) => [s.currency, s.frame]);

  it("is the issuer's primary (the frame) first, then its secondaries", () => {
    expect(shape(card("santander", 1))).toEqual([
      ["clp", true],
      ["usd", false],
    ]);
    expect(shape(card("lonestar", 2))).toEqual([["usd", true]]);
    expect(shape(card("euronova", 3))).toEqual([["eur", true]]);
    expect(shape(card("atlantic", 4))).toEqual([
      ["usd", true],
      ["eur", false],
    ]);
  });

  it("adds any other currency a statement of the card is in, after the issuer's", () => {
    const id = card("santander", 5);
    insertStatement(id, { source: "vitest streams eur.pdf", date: "20/05/2026", from: "21/04/2026", to: "20/05/2026", currency: "eur" });
    expect(shape(id)).toEqual([
      ["clp", true],
      ["usd", false],
      ["eur", false],
    ]);
    expect(streamIn(id, "eur")).toEqual({ accountId: id, currency: "eur", frame: false });
  });
});

describe("streamStatementFacturado: one rule for every stream", () => {
  let accountId = 0;
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-10T15:00:00Z"));
    accountId = createTempCardMaster({ issuer: "santander", last4: LAST4, key: KEY });
  });
  afterEach(() => {
    deleteTempCardMaster(accountId);
    vi.useRealTimers();
  });

  const period = { date: "24/09/2026", from: "25/08/2026", to: "24/09/2026" };

  it("a statement that prints its total bills it, in either stream", () => {
    const clp = insertStatement(accountId, { source: "vitest streams clp.pdf", ...period, currency: "clp", monto: 10_000 });
    const usd = insertStatement(accountId, { source: "vitest streams usd.pdf", ...period, currency: "usd", monto: 44 });
    expect(streamStatementFacturado(streamIn(accountId, "clp"), statementRow(accountId, clp))).toEqual({
      currency: "clp",
      amount: 10_000,
      frame: 10_000,
    });
    const rate = debtFramePerUnit("usd", "clp", debtFrameFxDateIso(accountId, period.date))!;
    expect(rate).toBeGreaterThan(0);
    expect(streamStatementFacturado(streamIn(accountId, "usd"), statementRow(accountId, usd))).toEqual({
      currency: "usd",
      amount: 44,
      frame: roundToCurrency(44 * rate, "clp"),
    });
  });

  it("with no printed total, each stream bills its OWN lines less settlement credits — never its co-dated twin's", () => {
    const clp = insertStatement(accountId, { source: "vitest streams clp.pdf", ...period, currency: "clp" });
    insertLine(clp, { date: "03/09/2026", merchant: "SUPERMERCADO VITEST", amount: 7_000, currency: "clp" });
    insertLine(clp, { date: "05/09/2026", merchant: "MONTO CANCELADO", amount: -2_000, currency: "clp" });
    // The dollar twin of the same close, its own lines: charges, a nota, a payment.
    const usd = insertStatement(accountId, { source: "vitest streams usd.pdf", ...period, currency: "usd" });
    insertLine(usd, { date: "01/09/2026", merchant: "APPLE.COM/BILL", amount: 12.41, currency: "usd" });
    insertLine(usd, { date: "02/09/2026", merchant: "VITEST CLOUD", amount: 20, currency: "usd" });
    insertLine(usd, { date: "05/09/2026", merchant: "NOTA DE CREDITO", amount: -3, currency: "usd" });
    insertLine(usd, { date: "09/09/2026", merchant: "MONTO CANCELADO", amount: -50, currency: "usd" });

    expect(streamStatementFacturado(streamIn(accountId, "clp"), statementRow(accountId, clp))).toEqual({
      currency: "clp",
      amount: 7_000,
      frame: 7_000,
    });
    const usdBilled = streamStatementFacturado(streamIn(accountId, "usd"), statementRow(accountId, usd));
    expect(usdBilled.amount).toBe(29.41);
    const rate = debtFramePerUnit("usd", "clp", debtFrameFxDateIso(accountId, period.date))!;
    expect(usdBilled.frame).toBe(roundToCurrency(29.41 * rate, "clp"));
  });

  it("a statement whose own lines net a credit bills that credit, in every stream (a statement billed what it printed)", () => {
    const usd = insertStatement(accountId, { source: "vitest streams usd.pdf", ...period, currency: "usd" });
    insertLine(usd, { date: "05/09/2026", merchant: "NOTA DE CREDITO", amount: -50, currency: "usd" });
    // The previous facturación's payment is no part of what this one billed.
    insertLine(usd, { date: "06/09/2026", merchant: "MONTO CANCELADO", amount: -20, currency: "usd" });
    const rate = debtFramePerUnit("usd", "clp", debtFrameFxDateIso(accountId, period.date))!;
    expect(streamStatementFacturado(streamIn(accountId, "usd"), statementRow(accountId, usd))).toEqual({
      currency: "usd",
      amount: -50,
      frame: roundToCurrency(-50 * rate, "clp"),
    });
    const clp = insertStatement(accountId, { source: "vitest streams clp.pdf", ...period, currency: "clp" });
    insertLine(clp, { date: "04/09/2026", merchant: "NOTA DE CREDITO", amount: -9_000, currency: "clp" });
    insertLine(clp, { date: "08/09/2026", merchant: "SUPERMERCADO VITEST", amount: 4_000, currency: "clp" });
    expect(streamStatementFacturado(streamIn(accountId, "clp"), statementRow(accountId, clp))).toEqual({
      currency: "clp",
      amount: -5_000,
      frame: -5_000,
    });
    // The facturación row shows both credits; the month's statement-frame balance carries them.
    const september = buildFacturaciones(accountId, []).find((f) => f.billing_month === "2026-09")!;
    expect(september.facturado).toBe(-5_000);
    expect(facturadoOtherStreamIn(september, "usd")!.amount).toBe(-50);
  });

  it("a statement with no billing line of its own and no plan reads null, and a statement of another stream throws", () => {
    const usd = insertStatement(accountId, { source: "vitest streams usd.pdf", ...period, currency: "usd" });
    insertLine(usd, { date: "09/09/2026", merchant: "MONTO CANCELADO", amount: -50, currency: "usd" });
    expect(streamStatementFacturado(streamIn(accountId, "usd"), statementRow(accountId, usd))).toEqual({
      currency: "usd",
      amount: null,
      frame: null,
    });
    const clp = insertStatement(accountId, { source: "vitest streams clp.pdf", ...period, currency: "clp" });
    expect(streamStatementFacturado(streamIn(accountId, "clp"), statementRow(accountId, clp))).toEqual({
      currency: "clp",
      amount: null,
      frame: null,
    });
    expect(() => streamStatementFacturado(streamIn(accountId, "clp"), statementRow(accountId, usd))).toThrow(/not in the CLP stream/);
  });
});

describe("the open month per stream", () => {
  let accountId = 0;
  const listing = (iso: string, merchant: string, amount: number, currency = "clp"): CcListingLine => ({
    transaction_date: iso,
    merchant,
    currency,
    amount,
    raw_line: `vitest-s2 ${merchant}`,
  });
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-06-10T15:00:00Z")); // June open; May closed by its statement
    accountId = createTempCardMaster({ issuer: "santander", last4: LAST4, key: `${KEY}-open` });
    insertStatement(accountId, { source: "vitest-s2 2026-05-20 clp.pdf", date: "20/05/2026", from: "21/04/2026", to: "20/05/2026", currency: "clp", monto: 0 });
  });
  afterEach(() => {
    deleteTempCardMaster(accountId);
    vi.useRealTimers();
  });

  it("reads the dollar stream from its own bucket, payments out", () => {
    const lines = [
      listing("2026-06-02", "FARMACIA S2", 8_500),
      listing("2026-06-04", "PAGO", -1_000),
      listing("2026-06-03", "CLOUD S2", 12.5, "usd"),
      listing("2026-06-05", "ABONO DE DIVISAS", -40, "usd"),
    ];
    expect(insertLines(accountId, { lines, errors: [] }, "cc_web_paste").inserted).toBe(4);
    const charges = openCycleChargesByStream(accountId, "2026-06");
    expect(charges.get("clp")).toEqual({ native: 8_500, frame: 8_500 });
    expect(charges.get("usd")!.native).toBe(12.5);
    const june = buildFacturaciones(accountId, []).find((f) => f.billing_month === "2026-06")!;
    expect(june.is_open_month).toBe(true);
    expect(june.facturado).toBe(8_500);
    expect(facturadoOtherStreamIn(june, "usd")!.amount).toBe(12.5);
  });

  it("«Upcoming» reckons the open row from what its cycle nets: a dollar refund in the open cycle lowers the closed bill once", () => {
    // May billed US$100 (and no pesos); June's cycle so far is a US$50 refund.
    insertStatement(accountId, { source: "vitest-s2 2026-05-20 usd.pdf", date: "20/05/2026", from: "21/04/2026", to: "20/05/2026", currency: "usd", monto: 100 });
    expect(insertLines(accountId, { lines: [listing("2026-06-03", "NOTA DE CREDITO", -50, "usd")], errors: [] }, "cc_web_paste").inserted).toBe(1);
    const facturaciones = buildFacturaciones(accountId, []);
    const june = facturaciones.find((f) => f.billing_month === "2026-06")!;
    // The row shows the dollars billed so far clamped at zero; what the cycle nets is the refund.
    expect(june.is_open_month).toBe(true);
    expect(facturadoOtherStreamIn(june, "usd")!.amount).toBe(0);
    const payments = cardPayments(accountId, facturaciones);
    expect(payments.open_credits.usd).toBe(50);
    expect(payments.open_net.usd).toBe(-50);
    const rows = upcomingPaymentRows(facturaciones, payments, "2026-06-10", "clp", () => 1_000);
    // US$100 billed less the US$50 refund: US$50 owed in all, on the closed bill; the open one owes nothing.
    expect(rows.map((r) => [r.billing_month, r.owed.usd])).toEqual([["2026-05", 50]]);
  });

  it("clamps each stream on its own: a dollar cycle in credit bills 0 dollars and leaves the pesos whole", () => {
    const lines = [listing("2026-06-02", "FARMACIA S2", 8_500), listing("2026-06-03", "NOTA DE CREDITO", -20, "usd")];
    expect(insertLines(accountId, { lines, errors: [] }, "cc_web_paste").inserted).toBe(2);
    expect(openCycleChargesByStream(accountId, "2026-06").get("usd")!.native).toBe(-20);
    const june = buildFacturaciones(accountId, []).find((f) => f.billing_month === "2026-06")!;
    expect(june.facturado).toBe(8_500);
    expect(facturadoOtherStreamIn(june, "usd")!.amount).toBe(0);
    expect(june.facturado_total).toBe(8_500);
    // The credit is the open cycle's, for the still-owed reckoning.
    expect(openFacturacionCredits(accountId, "2026-06")).toEqual({ clp: 0, usd: 20 });
    // The detalle row shows the same clamped facturado; the cycle's net (the refund included) is the
    // balance's, per stream.
    const { rows, owedByMonth } = buildBillingDetailByMonthWithOwed(accountId, []);
    const juneRow = rows.find((r) => r.billing_month === "2026-06")!;
    expect(juneRow.total_facturado).toBe(8_500);
    expect(owedByMonth.get("2026-06")!.usd).toBe(-20);
  });
});

describe("a provisional close the app estimated", () => {
  let accountId = 0;
  const JUNE_CLOSE = "20/06/2026";
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    // May closed by its statement, which announced June's close for the 20th: June is closed at the
    // bank with no statement and no feed figure (the estimate), July open.
    vi.setSystemTime(new Date("2026-06-25T15:00:00Z"));
    accountId = createTempCardMaster({ issuer: "santander", last4: LAST4, key: `${KEY}-provisional` });
    const may = insertStatement(accountId, { source: "vitest-s2p 2026-05-20 clp.pdf", date: "20/05/2026", from: "21/04/2026", to: "20/05/2026", currency: "clp", monto: 0 });
    db.prepare(`UPDATE cc_statements SET next_period_to = ? WHERE id = ?`).run(JUNE_CLOSE, may);
    // June's buckets: a peso purchase, and a dollar refund.
    const clpBucket = insertStatement(accountId, { source: openWebPasteSourcePdf("2026-06", "clp"), date: JUNE_CLOSE, from: "21/05/2026", to: JUNE_CLOSE, currency: "clp" });
    const usdBucket = insertStatement(accountId, { source: openWebPasteSourcePdf("2026-06", "usd"), date: JUNE_CLOSE, from: "21/05/2026", to: JUNE_CLOSE, currency: "usd" });
    insertLine(clpBucket, { date: "02/06/2026", merchant: "FARMACIA S2P", amount: 8_500, currency: "clp" });
    insertLine(usdBucket, { date: "03/06/2026", merchant: "NOTA DE CREDITO", amount: -20, currency: "usd" });
  });
  afterEach(() => {
    deleteTempCardMaster(accountId);
    vi.useRealTimers();
  });

  it("shows its dollars clamped on the row, while its anchor and the open roll carry the dollar credit", () => {
    const june = buildFacturaciones(accountId, []).find((f) => f.billing_month === "2026-06")!;
    expect(june.is_provisional_close).toBe(true);
    expect(june.facturado).toBe(8_500);
    expect(facturadoOtherStreamIn(june, "usd")!.amount).toBe(0);
    expect(june.facturado_total).toBe(8_500);

    const credit = debtFrameAmount(-20, "usd", "clp", debtFrameFxDateIso(accountId, JUNE_CLOSE), "vitest");
    expect(credit).toBeLessThan(0);
    const { rows, owedByMonth } = buildBillingDetailByMonthWithOwed(accountId, []);
    const juneRow = rows.find((r) => r.billing_month === "2026-06")!;
    expect(juneRow).toMatchObject({ provisional: true, as_of_kind: "statement", total_facturado: 8_500 });
    // The month-end anchor: 8.500 pesos and the US$20 credit (nothing in cuotas, nothing after the close).
    expect(juneRow.balance_statement).toBe(8_500 + credit);
    expect(owedByMonth.get("2026-06")).toEqual({ clp: 8_500, usd: -20 });
    // July rolls from June's balance: the credit carries.
    expect(rows.find((r) => r.billing_month === "2026-07")!.balance_statement).toBe(8_500 + credit);
    expect(owedByMonth.get("2026-07")).toEqual({ clp: 8_500, usd: -20 });
    // The bank cupo check's app side reads the close net too.
    expect(owedStreamIn(ccOwedByCurrency(accountId, "2026-06-25"), "usd").facturado).toBe(-20);
  });
});

describe("headerPaymentEvents: one reader per stream", () => {
  let accountId = 0;
  beforeEach(() => {
    accountId = createTempCardMaster({ issuer: "santander", last4: LAST4, key: `${KEY}-header` });
  });
  afterEach(() => deleteTempCardMaster(accountId));

  it("reads a stream's dated headers, its undated ones only when asked, its legs, and never a header of 0", () => {
    const period = { from: "25/08/2026", to: "24/09/2026", date: "24/09/2026" };
    insertStatement(accountId, { source: "vitest hdr clp.pdf", ...period, currency: "clp", monto: 1, pagado: -5_000, pagadoOn: "2026-09-05" });
    const usd = insertStatement(accountId, { source: "vitest hdr usd.pdf", ...period, currency: "usd", monto: 1, pagado: 12.5 });
    insertStatement(accountId, { source: "vitest hdr usd zero.pdf", date: "24/08/2026", from: "25/07/2026", to: "24/08/2026", currency: "usd", monto: 1, pagado: 0 });
    db.prepare(
      `INSERT INTO cc_header_payment_legs (account_id, statement_close_iso, currency, paid_on, amount_minor, source) VALUES (?, '2026-09-24', 'usd', '2026-09-07', 1250, 'bank_debit')`
    ).run(accountId);

    const clp = headerPaymentEvents(accountId, "clp", { dated: true });
    expect(clp.headers.map((h) => [h.currency, h.amount, h.paid_on])).toEqual([["clp", 5_000, "2026-09-05"]]);
    expect(clp.legs).toEqual([]);

    const usdDated = headerPaymentEvents(accountId, "usd", { dated: true });
    expect(usdDated.headers).toEqual([]);
    expect(usdDated.legs.map((g) => [g.currency, g.amount, g.paid_on, g.statement_date])).toEqual([["usd", 12.5, "2026-09-07", "24/09/2026"]]);

    const usdAll = headerPaymentEvents(accountId, "usd", { dated: false });
    expect(usdAll.headers.map((h) => [h.statement_id, h.amount, h.paid_on])).toEqual([[usd, 12.5, null]]);
  });

  it("a payment a statement line states is not its header leg's too: one leg to one line, by amount, near its day", () => {
    const st = insertStatement(accountId, { source: "vitest hdr legs.pdf", from: "25/08/2026", to: "24/09/2026", date: "24/09/2026", currency: "clp", monto: 1, pagado: 23_000 });
    const leg = db.prepare(
      `INSERT INTO cc_header_payment_legs (account_id, statement_close_iso, currency, paid_on, amount_minor, source) VALUES (?, '2026-09-24', 'clp', ?, ?, 'bank_debit')`
    );
    leg.run(accountId, "2026-09-07", 5_000);
    leg.run(accountId, "2026-09-08", 5_000);
    leg.run(accountId, "2026-09-04", 6_000);
    leg.run(accountId, "2026-09-03", 7_000);
    const before = normalizedPostCloseLines(accountId).reduce((sum, l) => sum + (l.amount ?? 0), 0);
    expect(before).toBe(-23_000);

    // The statement read again prints two of them as lines, the day before the bank debited each; a line of the same money
    // weeks away is another payment.
    const line = (date: string, merchant: string, amount: number) => {
      const id = insertLine(st, { date, merchant, amount, currency: "clp" });
      db.prepare(`UPDATE cc_statement_lines SET kind = 'card_payment' WHERE id = ?`).run(id);
      return id;
    };
    const first = line("06/09/2026", "MONTO CANCELADO", -5_000);
    line("03/09/2026", "MONTO CANCELADO B", -6_000);
    line("22/09/2026", "MONTO CANCELADO C", -7_000);
    clearAggregationCache();

    const { legs, legs_on_lines } = headerPaymentEvents(accountId, "clp", { dated: true });
    expect(legs.map((g) => [g.paid_on, g.amount])).toEqual([["2026-09-08", 5_000], ["2026-09-03", 7_000]]);
    expect(legs_on_lines.get(first)?.paid_on).toBe("2026-09-07");
    // The owed walk: the three lines and the two legs no line states.
    expect(normalizedPostCloseLines(accountId).map((l) => l.amount).sort()).toEqual([-5_000, -5_000, -6_000, -7_000, -7_000]);
    expect(listStreamPaymentEventsForAccount(accountId, "clp").reduce((sum, e) => sum + e.amount, 0)).toBe(30_000);
    // A payment both state counts on the bank's day, where it already counted.
    expect(normalizedPostCloseLines(accountId).map((l) => l.iso).sort()).toEqual(["2026-09-03", "2026-09-04", "2026-09-07", "2026-09-08", "2026-09-22"]);
    // A pairing made with a leg is still found: the line that now states the payment answers on the leg's day.
    expect(listCcPaymentEvidenceRows(accountId).map((r) => [r.kind, r.pago_iso, r.amount]).sort()).toEqual([
      ["header", "2026-09-03", 7_000],
      ["header", "2026-09-08", 5_000],
      ["line", "2026-09-04", 6_000],
      ["line", "2026-09-07", 5_000],
      ["line", "2026-09-22", 7_000],
    ]);
  });

  it("the header's total says whether its legs are the lines printed: whatever their days and parts, or none of them", () => {
    const leg = db.prepare(
      `INSERT INTO cc_header_payment_legs (account_id, statement_close_iso, currency, paid_on, amount_minor, source) VALUES (?, ?, 'clp', ?, ?, ?)`
    );
    const close = (month: number, pagado: number, lines: [string, number][]) => {
      const mm = (m: number) => String(m).padStart(2, "0");
      const st = insertStatement(accountId, { source: `vitest hdr total ${month}.pdf`, from: `25/${mm(month - 1)}/2026`, to: `24/${mm(month)}/2026`, date: `24/${mm(month)}/2026`, currency: "clp", monto: 1, pagado });
      for (const [day, amount] of lines) {
        const id = insertLine(st, { date: `${day}/${mm(month)}/2026`, merchant: `MONTO CANCELADO ${day}`, amount: -amount, currency: "clp" });
        db.prepare(`UPDATE cc_statement_lines SET kind = 'card_payment' WHERE id = ?`).run(id);
      }
    };
    // Two equal payments two days apart, one printed as a line: the leg is the other.
    leg.run(accountId, "2026-07-24", "2026-07-07", 5_000, "bank_debit");
    close(7, 10_000, [["05", 5_000]]);
    // Paid in two parts, both printed: a leg of the whole on the day it was due is neither a third payment.
    leg.run(accountId, "2026-08-24", "2026-08-10", 9_000, "pay_by");
    close(8, 9_000, [["02", 4_000], ["04", 5_000]]);
    // Paid weeks before the day the leg supposes.
    leg.run(accountId, "2026-09-24", "2026-09-22", 7_000, "pay_by");
    close(9, 7_000, [["01", 7_000]]);
    clearAggregationCache();
    expect(headerPaymentEvents(accountId, "clp", { dated: true }).legs.map((g) => g.paid_on)).toEqual(["2026-07-07"]);
    expect(normalizedPostCloseLines(accountId).reduce((sum, l) => sum + (l.amount ?? 0), 0)).toBe(-26_000);
    expect(listStreamPaymentEventsForAccount(accountId, "clp").reduce((sum, e) => sum + e.amount, 0)).toBe(26_000);
  });

  it("two payments of one day whose lines share a key (the parser's, blind to a dollar amount) both count", () => {
    const period = { from: "25/08/2026", to: "24/09/2026", date: "24/09/2026" };
    const st = insertStatement(accountId, { source: "vitest key usd.pdf", ...period, currency: "usd", monto: 1 });
    const next = insertStatement(accountId, { source: "vitest key usd next.pdf", from: "25/09/2026", to: "23/10/2026", date: "23/10/2026", currency: "usd", monto: 1 });
    for (const [on, amount] of [[st, -40], [next, -24.86], [next, -24.86]] as const) {
      const id = insertLine(on, { date: "20/09/2026", merchant: `ABONO DE DIVISAS ${on} ${Math.random()}`, amount, currency: "usd" });
      db.prepare(`UPDATE cc_statement_lines SET kind = 'card_payment', dedupe_key = 'vitest-one-key' WHERE id = ?`).run(id);
    }
    clearAggregationCache();
    // The same line printed twice counts once, as before.
    expect(postCloseNativeAdjustment(accountId, "2026-09-01", "2026-09-30").usd).toBe(-64.86);
  });

  it("throws on a printed date that is not ISO", () => {
    insertStatement(accountId, { source: "vitest hdr bad.pdf", from: "25/08/2026", to: "24/09/2026", date: "24/09/2026", currency: "clp", monto: 1, pagado: 5_000, pagadoOn: "05/09/2026" });
    expect(() => headerPaymentEvents(accountId, "clp", { dated: true })).toThrow(/invalid monto_pagado_anterior_date/);
  });
});
