import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "./db.js";
import { cardStreamIn, cardStreams } from "./cards/cardCurrencies.js";
import { createTempCardMaster, deleteTempCardMaster } from "./test/tempCardMaster.js";
import {
  balanceUsdFxDateIso,
  openCycleChargesByStream,
  openFacturacionCredits,
  streamStatementFacturado,
} from "./ccBillingBalances.js";
import { debtFramePerUnit } from "./ccExpenseAmountClp.js";
import { listCcStatementsForAccount } from "./ccStatementsDb.js";
import { buildFacturaciones, facturadoForeignIn } from "./ccBillingViews.js";
import { insertLines } from "./cards/lineWrites.js";
import type { CcListingLine } from "./ccWebPasteParse.js";
import { headerPaymentEvents } from "./cards/headerPayments.js";
import { roundToCurrency } from "./displayUnits.js";

/**
 * One statement model per card currency (docs/card-statement-streams-plan.md S2): a card's streams,
 * a statement's facturado by one rule in every stream, the open month per stream and the one reader
 * of header payments. Every card here is a temporary master of its own.
 */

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
           card_last4, layout, currency, monto_facturado, monto_pagado_anterior, monto_pagado_anterior_date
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
        opts.monto ?? null,
        opts.pagado ?? null,
        opts.pagadoOn ?? null
      ).lastInsertRowid
  );
}

function insertLine(statementId: number, line: { date: string; merchant: string; amount: number; currency: string }): number {
  return Number(
    db
      .prepare(
        `INSERT INTO cc_statement_lines (
           statement_id, transaction_date, merchant, amount, currency, installment_flag, dedupe_key, raw_line
         ) VALUES (?, ?, ?, ?, ?, 0, ?, 'vitest')`
      )
      .run(statementId, line.date, line.merchant, line.amount, line.currency, `${KEY}-${statementId}-${line.merchant}-${line.date}`)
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
    expect(cardStreamIn(id, "eur")).toEqual({ accountId: id, currency: "eur", frame: false });
    expect(() => cardStreamIn(id, "gbp")).toThrow(/no GBP stream/);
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
    expect(streamStatementFacturado(cardStreamIn(accountId, "clp"), statementRow(accountId, clp))).toEqual({
      currency: "clp",
      amount: 10_000,
      frame: 10_000,
    });
    const rate = debtFramePerUnit("usd", "clp", balanceUsdFxDateIso(accountId, period.date))!;
    expect(rate).toBeGreaterThan(0);
    expect(streamStatementFacturado(cardStreamIn(accountId, "usd"), statementRow(accountId, usd))).toEqual({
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
    insertLine(usd, { date: "01/09/2026", merchant: "APPLE.COM/BILL", amount: 13.52, currency: "usd" });
    insertLine(usd, { date: "02/09/2026", merchant: "VITEST CLOUD", amount: 20, currency: "usd" });
    insertLine(usd, { date: "05/09/2026", merchant: "NOTA DE CREDITO", amount: -3, currency: "usd" });
    insertLine(usd, { date: "09/09/2026", merchant: "MONTO CANCELADO", amount: -50, currency: "usd" });

    expect(streamStatementFacturado(cardStreamIn(accountId, "clp"), statementRow(accountId, clp))).toEqual({
      currency: "clp",
      amount: 7_000,
      frame: 7_000,
    });
    const usdBilled = streamStatementFacturado(cardStreamIn(accountId, "usd"), statementRow(accountId, usd));
    expect(usdBilled.amount).toBe(30.52);
    const rate = debtFramePerUnit("usd", "clp", balanceUsdFxDateIso(accountId, period.date))!;
    expect(usdBilled.frame).toBe(roundToCurrency(30.52 * rate, "clp"));
  });

  it("a stream whose own lines bill nothing reads null, and a statement of another stream throws", () => {
    const usd = insertStatement(accountId, { source: "vitest streams usd.pdf", ...period, currency: "usd" });
    insertLine(usd, { date: "05/09/2026", merchant: "NOTA DE CREDITO", amount: -3, currency: "usd" });
    expect(streamStatementFacturado(cardStreamIn(accountId, "usd"), statementRow(accountId, usd))).toEqual({
      currency: "usd",
      amount: null,
      frame: null,
    });
    expect(() => streamStatementFacturado(cardStreamIn(accountId, "clp"), statementRow(accountId, usd))).toThrow(/not in the CLP stream/);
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
    expect(facturadoForeignIn(june, "usd")!.amount).toBe(12.5);
  });

  it("clamps each stream on its own: a dollar cycle in credit bills 0 dollars and leaves the pesos whole", () => {
    const lines = [listing("2026-06-02", "FARMACIA S2", 8_500), listing("2026-06-03", "NOTA DE CREDITO", -20, "usd")];
    expect(insertLines(accountId, { lines, errors: [] }, "cc_web_paste").inserted).toBe(2);
    expect(openCycleChargesByStream(accountId, "2026-06").get("usd")!.native).toBe(-20);
    const june = buildFacturaciones(accountId, []).find((f) => f.billing_month === "2026-06")!;
    expect(june.facturado).toBe(8_500);
    expect(facturadoForeignIn(june, "usd")!.amount).toBe(0);
    expect(june.facturado_total).toBe(8_500);
    // The credit is the open cycle's, for the still-owed reckoning.
    expect(openFacturacionCredits(accountId, "2026-06")).toEqual({ clp: 0, usd: 20 });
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
      `INSERT INTO cc_header_payment_legs (account_id, statement_close_iso, currency, paid_on, amount, source) VALUES (?, '2026-09-24', 'usd', '2026-09-07', 12.5, 'bank_debit')`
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

  it("throws on a printed date that is not ISO", () => {
    insertStatement(accountId, { source: "vitest hdr bad.pdf", from: "25/08/2026", to: "24/09/2026", date: "24/09/2026", currency: "clp", monto: 1, pagado: 5_000, pagadoOn: "05/09/2026" });
    expect(() => headerPaymentEvents(accountId, "clp", { dated: true })).toThrow(/invalid monto_pagado_anterior_date/);
  });
});
