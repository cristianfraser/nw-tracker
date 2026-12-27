import { minorAmountSql } from "../moneySql.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toMinorIn } from "../displayUnits.js";
import { db } from "../db.js";
import { createTempCardMaster, deleteTempCardMaster } from "../test/tempCardMaster.js";
import { parsedStatements, type ParsedRecord } from "../test/parsedStatementRecords.js";
import { importStatementDocuments } from "./statementLinePlanApply.js";
import { openWebPasteSourcePdf, parseOpenWebPasteBucket } from "./openWebPasteSource.js";
import { billingMonthForManualLedgerPurchase, pdfClosedBillingMonthsForAccount } from "./facturacion.js";
import { settleBucketsOfStatementsNotComing } from "./bucketsNotComing.js";
import { withCardLineSession } from "./lineWriteSession.js";
import { ccOwedByCurrency, owedStreamIn } from "../ccOwedByCurrency.js";
import { buildBillingDetailByMonthWithOwed, buildFacturaciones, facturadoOtherStreamIn } from "../ccBillingViews.js";

/**
 * A month that closes with its dollar statement proven not coming (the bank closed a later
 * facturación) settles its dollar bucket by the rule every bucket follows when its statement
 * arrives: an in-cycle line is kept as an annulled purchase on the close day, a line outside the
 * cycle moves to the open facturación's bucket of its currency.
 */

const LAST4 = "7401";

function pesoStatement(close: string, from: string, amount: number): ParsedRecord[] {
  const doc = `vitest-not-coming ${close.split("/").reverse().join("-")} clp.pdf`;
  return [
    {
      card_group: "santander",
      source_pdf: doc,
      statement_date: close,
      period_from: from,
      period_to: close,
      transaction_date: `05/${close.slice(3)}`,
      merchant: "TIENDA NC",
      amount_clp: String(amount),
      installment_flag: "false",
      dedupe_key: `vitest-not-coming-${close}`,
      row_id: `vitest-not-coming-${close}-r0`,
      currency: "clp",
      parser_layout: "wide_master_simple",
      statement_monto_facturado: String(amount),
      pdf_total_operaciones: String(amount),
      statement_monto_pagado_anterior: "-50000",
      statement_saldo_anterior: "0",
    },
  ];
}

describe("a bucket whose statement is not coming", () => {
  let accountId = 0;
  const line = (bucket: number, day: string, merchant: string, amount: number): number =>
    Number(
      db
        .prepare(
          `INSERT INTO cc_statement_lines (statement_id, transaction_date, merchant, amount_minor, currency, installment_flag, dedupe_key, parser_row_id, raw_line)
           VALUES (?, ?, ?, ?, 'usd', 0, ?, ?, 'vitest')`
        )
        .run(bucket, day, merchant, toMinorIn(amount, "usd"), `vitest-nc|${merchant}`, `web:vitest-nc|${merchant}`).lastInsertRowid
    );
  const bucketOf = (lineId: number) =>
    db
      .prepare(`SELECT s.source_pdf, s.source_kind FROM cc_statement_lines l JOIN cc_statements s ON s.id = l.statement_id WHERE l.id = ?`)
      .get(lineId) as { source_pdf: string; source_kind: string } | undefined;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-08-10T15:00:00Z"));
    accountId = createTempCardMaster({ issuer: "santander", last4: LAST4, key: "vitest-buckets-not-coming" });
    // May billed in both currencies: the card's history carries dollars, so June waits for them.
    importStatementDocuments(accountId, parsedStatements(pesoStatement("20/05/2026", "21/04/2026", 10_000)));
    db.prepare(
      `INSERT INTO cc_statements (account_id, card_group, source_pdf, statement_date, period_from, period_to, card_last4, layout, currency)
       VALUES (?, 'INTL', 'vitest-not-coming 2026-05-20 usd.pdf', '20/05/2026', '21/04/2026', '20/05/2026', ?, 'international_usd', 'usd')`
    ).run(accountId, LAST4);
    importStatementDocuments(accountId, parsedStatements(pesoStatement("20/06/2026", "21/05/2026", 20_000)));
  });

  afterEach(() => {
    deleteTempCardMaster(accountId);
    vi.useRealTimers();
  });

  it("keeps a payment a person entered: it goes on to the open facturación", () => {
    const juneUsd = Number(
      db
        .prepare(
          `INSERT INTO cc_statements (account_id, card_group, source_pdf, statement_date, card_last4, layout, currency)
           VALUES (?, 'santander', ?, '20/06/2026', ?, 'compact', 'usd')`
        )
        .run(accountId, openWebPasteSourcePdf("2026-06", "usd"), LAST4).lastInsertRowid
    );
    const byHand = line(juneUsd, "12/06/2026", "PAGO NC", -8);
    db.prepare(`UPDATE cc_statement_lines SET kind = 'card_payment' WHERE id = ?`).run(byHand);
    db.prepare(`INSERT INTO cc_planted_payment_lines (line_id, account_id, source, currency, amount_minor, paid_on) VALUES (?, ?, 'cc_manual_payment', 'usd', 800, '2026-06-12')`).run(byHand, accountId);
    const r = importStatementDocuments(accountId, parsedStatements(pesoStatement("20/07/2026", "21/06/2026", 30_000)));
    expect(r.bucket.statements_not_coming).toMatchObject({ moved: [byHand], removed_without_pair: [] });
    expect(parseOpenWebPasteBucket(bucketOf(byHand)!.source_pdf)).toEqual({ month: billingMonthForManualLedgerPurchase(accountId)!, currency: "usd" });
  });

  it("settles June's dollar bucket once a later peso close proves its statement is not coming", () => {
    const juneUsd = Number(
      db
        .prepare(
          `INSERT INTO cc_statements (account_id, card_group, source_pdf, statement_date, card_last4, layout, currency)
           VALUES (?, 'santander', ?, '20/06/2026', ?, 'compact', 'usd')`
        )
        .run(accountId, openWebPasteSourcePdf("2026-06", "usd"), LAST4).lastInsertRowid
    );
    const inCycle = line(juneUsd, "10/06/2026", "CLOUD NC", 12.5);
    const payment = line(juneUsd, "12/06/2026", "PAGO NC", -8);
    const credit = line(juneUsd, "13/06/2026", "DEVOL NC", -2);
    const setKind = db.prepare(`UPDATE cc_statement_lines SET kind = ? WHERE id = ?`);
    setKind.run("card_payment", payment);
    setKind.run("card_refund", credit);
    const beforeCycle = line(juneUsd, "15/05/2026", "EARLY NC", 3.25);
    // June waits for its dollar statement: nothing settles its bucket yet.
    expect(pdfClosedBillingMonthsForAccount(accountId).has("2026-06")).toBe(false);
    expect(withCardLineSession(accountId, "vitest", () => settleBucketsOfStatementsNotComing(accountId)).settled).toEqual([]);

    // July's peso statement: the bank closed a later facturación, June's dollars are not coming.
    const r = importStatementDocuments(accountId, parsedStatements(pesoStatement("20/07/2026", "21/06/2026", 30_000)));
    expect(pdfClosedBillingMonthsForAccount(accountId).has("2026-06")).toBe(true);
    expect(r.bucket.statements_not_coming).toMatchObject({
      settled: [{ billing_month: "2026-06", currency: "usd", close: "2026-06-20" }],
      annulled: [inCycle],
      moved: [beforeCycle],
      removed_without_pair: [
        { line_id: payment, reason: "payment_not_on_statement" },
        { line_id: credit, reason: "not_annullable" },
      ],
    });
    expect(
      db.prepare(`SELECT currency, ${minorAmountSql("amount_minor", "currency")} AS amount, merchant, purchase_date, annulled_on, basis FROM cc_annulled_purchases WHERE account_id = ?`).all(accountId)
    ).toEqual([{ currency: "usd", amount: 12.5, merchant: "CLOUD NC", purchase_date: "2026-06-10", annulled_on: "2026-06-20", basis: "statement_close" }]);
    expect(bucketOf(inCycle)).toBeUndefined();
    const openBm = billingMonthForManualLedgerPurchase(accountId)!;
    expect(parseOpenWebPasteBucket(bucketOf(beforeCycle)!.source_pdf)).toEqual({ month: openBm, currency: "usd" });
    expect((db.prepare(`SELECT COUNT(*) AS n FROM cc_statement_lines WHERE statement_id = ?`).get(juneUsd) as { n: number }).n).toBe(0);

    // The cupo check's app side counts the moved line once, the annulled purchase not at all.
    expect(owedStreamIn(ccOwedByCurrency(accountId, "2026-08-09"), "usd").open_cycle_lines).toBe(3.25);

    // Idempotent: nothing left to settle.
    expect(withCardLineSession(accountId, "vitest", () => settleBucketsOfStatementsNotComing(accountId)).settled).toEqual([]);
  });

  it("until a write settles it, a closed month's dollar bucket is no slot of its month: its lines count once, in the open month", () => {
    const juneUsd = Number(
      db
        .prepare(
          `INSERT INTO cc_statements (account_id, card_group, source_pdf, statement_date, card_last4, layout, currency)
           VALUES (?, 'santander', ?, '20/06/2026', ?, 'compact', 'usd')`
        )
        .run(accountId, openWebPasteSourcePdf("2026-06", "usd"), LAST4).lastInsertRowid
    );
    line(juneUsd, "10/06/2026", "CLOUD NC", 12.5);
    // July's peso statement lands with no card write behind it: June is closed, its dollars proven
    // not coming, and the bucket is still on file (`settleBucketsOfStatementsNotComing` not run).
    db.prepare(
      `INSERT INTO cc_statements (account_id, card_group, source_pdf, statement_date, period_from, period_to, card_last4, layout, currency, monto_facturado_minor)
       VALUES (?, 'santander', 'vitest-not-coming 2026-07-20 clp raw.pdf', '20/07/2026', '21/06/2026', '20/07/2026', ?, 'compact', 'clp', 30000)`
    ).run(accountId, LAST4);
    expect(pdfClosedBillingMonthsForAccount(accountId).has("2026-06")).toBe(true);
    const openBm = billingMonthForManualLedgerPurchase(accountId)!;
    expect(openBm).toBe("2026-08");

    // June's row bills no dollars from the bucket (no statement in them); the open month counts the line.
    const byMonth = new Map(buildFacturaciones(accountId, []).map((f) => [f.billing_month, f]));
    expect(facturadoOtherStreamIn(byMonth.get("2026-06")!, "usd")!.amount).toBeNull();
    expect(facturadoOtherStreamIn(byMonth.get(openBm)!, "usd")!.amount).toBe(12.5);

    // The month-end anchors count it once: owed at June's and July's month-ends (billed by August),
    // and in August's open roll.
    const { owedByMonth } = buildBillingDetailByMonthWithOwed(accountId, []);
    expect(owedByMonth.get("2026-06")!.usd).toBe(12.5);
    expect(owedByMonth.get("2026-07")!.usd).toBe(12.5);
    expect(owedByMonth.get(openBm)!.usd).toBe(12.5);
    // The cupo check's app side, once.
    expect(owedStreamIn(ccOwedByCurrency(accountId, "2026-08-09"), "usd").total).toBe(12.5);
  });
});
