/**
 * What a card holds after its payment receipts and its statements may not depend on the order they
 * arrive in: every order of a small generated set ends with the same lines, planted payments, receipts
 * and transfers. Each order runs in a transaction that is rolled back, on a card of the test's own.
 */
import fc from "fast-check";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { EMPTY_CARD_STATEMENT_HEADER, type CardCanonicalLine, type CardCanonicalStatement } from "nw-tracker-contracts";
import { hasOpenAppMessage } from "../appMessages.js";
import { clearAggregationCache } from "../cacheRegistry.js";
import { recordManualCardPayment } from "../ccManualPayments.js";
import { db } from "../db.js";
import { rolledBack } from "../ingestReceiver.js";
import { minorAmountSql } from "../moneySql.js";
import { applyPaymentReceipt } from "../santanderCcPaymentReceipts.js";
import { snapshotCardDerivedTables } from "../test/snapshotTables.js";
import { createTempCardMaster, deleteTempCardMaster } from "../test/tempCardMaster.js";
import { cardPaymentTieKey, recheckCardPaymentTies } from "./cardPaymentTies.js";
import { importStatementDocuments } from "./statementLinePlanApply.js";

const LAST4 = "7096";
const AMOUNTS = [111_300, 222_600] as const;

/** `hand`: entered by a person, not read from a mail. `where` and `after`: how its close prints it, in the header, on a line, in both or not at all, some days later. */
type Payment = { what: "payment"; day: number; amount: 0 | 1; hand: boolean; where: "header" | "line" | "both" | "none"; after: number; undated?: boolean };
/** A close: the 20th of its month. It prints every payment of its cycle; a header holds one, the rest are lines. */
type Statement = { what: "statement"; month: 9 | 10 };
type Doc = Payment | Statement;

const dayOf = (p: Payment): string => new Date(Date.UTC(2026, 8, 1 + p.day)).toISOString().slice(0, 10);
const later = (iso: string, days: number): string => new Date(Date.parse(iso) + days * 86_400_000).toISOString().slice(0, 10);

function line(id: string, iso: string, merchant: string, amount: number): CardCanonicalLine {
  return {
    kind: amount > 0 ? "card_purchase" : "card_payment",
    transaction_date: iso, posting_date: null, printed_transaction_date: null, printed_posting_date: null,
    merchant, description: null, place: null, country: null, currency: "clp", amount, origin_amount: null,
    installment: null, origin_card_last4: null, cuota_purchase: null,
    document: { line_id: id, dedupe_key: id, section: "compact", raw_text: merchant, duplicate_across_statements: false },
  };
}

function statementOf(s: Statement, payments: readonly Payment[]): CardCanonicalStatement {
  const mm = (m: number) => String(m).padStart(2, "0");
  const iso = (m: number, d: number) => `2026-${mm(m)}-${mm(d)}`;
  const printed = payments
    .map((p) => ({ amount: AMOUNTS[p.amount]!, on: later(dayOf(p), p.after), where: p.where, undated: p.undated, id: payments.indexOf(p) }))
    .filter((p) => p.where !== "none" && p.on >= iso(s.month - 1, 20) && p.on < iso(s.month, 20));
  // A header of a line's amount is that line's payment, by its own rule.
  const header = printed.find((p) => p.where !== "line" && !printed.some((q) => q !== p && q.amount === p.amount));
  return {
    document: `vitest-payment-order 2026-${mm(s.month)}-20.pdf`,
    card_group: "santander",
    close: `20/${mm(s.month)}/2026`, period_from: `21/${mm(s.month - 1)}/2026`, period_to: `20/${mm(s.month)}/2026`,
    pay_by: null, card_last4: LAST4, card_product: null, currency: "clp", layout: "compact",
    header: {
      ...EMPTY_CARD_STATEMENT_HEADER,
      monto_facturado: 9_000 + s.month,
      monto_facturado_anterior: 77_700,
      ...(header ? { monto_pagado_anterior: -header.amount, monto_pagado_anterior_date: header.undated ? null : header.on } : {}),
    },
    lines: [
      line(`vitest-order-shop-${s.month}`, iso(s.month, 2), "VITEST ORDEN TIENDA", 9_000 + s.month),
      ...printed.filter((p) => p !== header || p.where === "both").map((p) => line(`vitest-order-paid-${p.id}`, p.on, "MONTO CANCELADO", -p.amount)),
    ],
  };
}

describe("a card's payments and statements, in any order", () => {
  const restoreDerived = snapshotCardDerivedTables();
  let card = 0;
  let payer = 0;
  beforeAll(() => {
    card = createTempCardMaster({ issuer: "santander", last4: LAST4, key: "vitest-payment-order" });
    const group = db.prepare(`SELECT id FROM asset_groups WHERE slug = 'cash_eqs__cuenta_corriente'`).get() as { id: number };
    payer = Number(db.prepare(`INSERT INTO accounts (asset_group_id, name, import_key) VALUES (?, 'Vitest order payer', 'vitest:payment-order-payer')`).run(group.id).lastInsertRowid);
    db.prepare(
      `INSERT INTO checking_cartola_imports (account_id, period_month, source_file, period_from, period_to) VALUES (?, '2026-08', 'vitest-order-payer.pdf', '2026-07-31', '2026-08-31')`
    ).run(payer);
  });
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-05T15:00:00Z"));
  });
  afterEach(() => void vi.useRealTimers());
  afterAll(() => {
    db.prepare(`DELETE FROM checking_cartola_imports WHERE account_id = ?`).run(payer);
    db.prepare(`DELETE FROM accounts WHERE id = ?`).run(payer);
    deleteTempCardMaster(card);
    restoreDerived();
  });

  /** What the documents leave, applied in this order; ids and the emptied listing buckets left out. */
  function stateAfter(order: readonly Doc[], payments: readonly Payment[]) {
    try {
      return rolledBack(() => {
        for (const d of order) {
          // One open transaction: what a write read before the next document is dropped by hand.
          clearAggregationCache();
          if (d.what === "statement") {
            importStatementDocuments(card, [statementOf(d, payments)]);
          } else if (d.hand) {
            recordManualCardPayment({ from_account_id: payer, card_account_id: card, currency: "clp", amount: AMOUNTS[d.amount]!, paid_on: dayOf(d) });
          } else {
            applyPaymentReceipt(
              { kind: "clp", paid_from_account_id: payer, paid_on: dayOf(d), amount_clp: AMOUNTS[d.amount]!, amount_usd: null, card_last4: LAST4 },
              `<vitest-order-${payments.indexOf(d)}@test>`
            );
          }
        }
        const all = (sql: string) => db.prepare(sql).all(card);
        return {
          lines: all(
            `SELECT CASE WHEN s.source_kind = 'listing_open' THEN 'open' ELSE s.source_pdf END AS document, l.transaction_date, l.merchant,
                    ${minorAmountSql("l.amount_minor", "l.currency")} AS amount
             FROM cc_statement_lines l JOIN cc_statements s ON s.id = l.statement_id WHERE s.account_id = ? ORDER BY 1, 2, 3, 4`
          ) as { document: string; amount: number }[],
          planted: all(`SELECT source, currency, amount_minor, paid_on FROM cc_planted_payment_lines WHERE account_id = ? ORDER BY paid_on, amount_minor`),
          transfers: all(`SELECT occurred_on, amount_minor, flow_kind FROM movements WHERE to_account_id = ? ORDER BY 1, 2`),
          written: all(
            `SELECT t.message_id FROM santander_synthetic_cc_payment_transfers t JOIN movements m ON m.id = t.movement_id WHERE m.to_account_id = ? ORDER BY 1`
          ),
          asked: db
            .prepare(`SELECT (SELECT json_array_length(facts_json) FROM condition_facts f WHERE f.condition_key = m.condition_key) AS facts FROM app_messages m WHERE m.condition_key = ? AND m.resolved_at IS NULL`)
            .all(cardPaymentTieKey(card)),
          by_hand: all(
            `SELECT amount_minor, paid_on, planted_line_id IS NULL AS no_line, confirmed_on FROM cc_manual_payments WHERE card_account_id = ? ORDER BY paid_on, amount_minor`
          ),
        };
      });
    } finally {
      clearAggregationCache();
    }
  }

  const receipt = (day: number, opts: Partial<Payment> = {}): Payment => ({ what: "payment", day, amount: 0, hand: false, where: "header", after: 0, ...opts });
  const september: Statement = { what: "statement", month: 9 };
  const october: Statement = { what: "statement", month: 10 };

  it("a payment before the statement that states it only in the header leaves no card line, as after it", () => {
    for (const p of [receipt(7), receipt(16, { after: 2 }), receipt(7, { hand: true })]) {
      const after = stateAfter([september, p], [p]);
      expect(after.lines.map((l) => l.amount)).toEqual([9_009]);
      expect(after.planted).toEqual([]);
      expect(after.transfers).toHaveLength(1);
      expect(stateAfter([p, september], [p])).toEqual(after);
      const both = stateAfter([september, october, p], [p]);
      for (const order of [[p, october, september], [october, p, september], [p, september, october]]) expect(stateAfter(order, [p])).toEqual(both);
    }
  });

  it("a payment its statement prints in the header and on a line keeps its planted line, restated", () => {
    const p = receipt(7, { where: "both", after: 2 });
    const after = stateAfter([september, p], [p]);
    expect(after.lines.map((l) => l.amount)).toEqual([9_009, -111_300]);
    expect(after.planted).toEqual([]);
    expect(stateAfter([p, september], [p])).toEqual(after);
    // In place: the payment keeps the flow it had.
    rolledBack(() => {
      clearAggregationCache();
      applyPaymentReceipt({ kind: "clp", paid_from_account_id: payer, paid_on: dayOf(p), amount_clp: AMOUNTS[0], amount_usd: null, card_last4: LAST4 }, "<vitest-order-both@test>");
      const planted = db.prepare(`SELECT line_id FROM cc_planted_payment_lines WHERE account_id = ?`).get(card) as { line_id: number };
      clearAggregationCache();
      importStatementDocuments(card, [statementOf(september, [p])]);
      expect(db.prepare(`SELECT merchant FROM cc_statement_lines WHERE id = ?`).get(planted.line_id)).toEqual({ merchant: "MONTO CANCELADO" });
    });
    clearAggregationCache();
  });

  it("a header that prints no day states the payment of its period, in either order", () => {
    const p = receipt(7, { undated: true });
    const after = stateAfter([september, p], [p]);
    expect(after.planted).toEqual([]);
    expect(stateAfter([p, september], [p])).toEqual(after);
  });

  it("two equal payments and one header that fits both end the same in every order: one line, and a question", () => {
    for (const hand of [false, true]) {
      const [a, b] = [receipt(7, { hand, after: 3 }), receipt(9, { hand, where: "none" })];
      const end = stateAfter([september, a, b], [a, b]);
      expect(end.lines.map((l) => [l.document, l.amount])).toEqual([["open", -111_300], ["vitest-payment-order 2026-09-20.pdf", 9_009]]);
      expect(end.planted).toMatchObject([{ paid_on: "2026-09-10" }]);
      expect(end.asked).toEqual([{ facts: 2 }]);
      for (const order of [[september, b, a], [a, september, b], [b, september, a], [a, b, september], [b, a, september]]) expect(stateAfter(order, [a, b])).toEqual(end);
    }
  });

  it("two equal payments of one day are two lines until the bank bills them", () => {
    const pair = [receipt(7, { where: "none" }), receipt(7, { where: "none" })];
    expect(stateAfter(pair, pair).planted).toHaveLength(2);
    const [a, b] = [receipt(7), receipt(7, { where: "none" })];
    const end = stateAfter([september, a, b], [a, b]);
    expect(end.planted).toHaveLength(1);
    expect(end.asked).toEqual([]);
    for (const order of [[a, september, b], [a, b, september]]) expect(stateAfter(order, [a, b])).toEqual(end);
  });

  it("a tie ends with the payment that was never made", () => {
    rolledBack(() => {
      clearAggregationCache();
      importStatementDocuments(card, [statementOf(september, [receipt(7, { after: 3 })])]);
      for (const day of [7, 9]) {
        clearAggregationCache();
        applyPaymentReceipt({ kind: "clp", paid_from_account_id: payer, paid_on: dayOf(receipt(day)), amount_clp: AMOUNTS[0], amount_usd: null, card_last4: LAST4 }, `<vitest-order-tie-${day}@test>`);
      }
      expect(hasOpenAppMessage(cardPaymentTieKey(card))).toBe(true);
      db.prepare(`DELETE FROM santander_synthetic_cc_payment_transfers WHERE message_id = '<vitest-order-tie-7@test>'`).run();
      db.prepare(`DELETE FROM movements WHERE to_account_id = ? AND occurred_on = ?`).run(card, dayOf(receipt(7)));
      clearAggregationCache();
      recheckCardPaymentTies();
      expect(hasOpenAppMessage(cardPaymentTieKey(card))).toBe(false);
    });
    clearAggregationCache();
  });

  it("a header that prints a payment's day is that payment's, whichever came first", () => {
    for (const hand of [false, true]) {
      const [a, b] = [receipt(7, { hand, where: "none" }), receipt(9, { hand })];
      const end = stateAfter([september, a, b], [a, b]);
      expect(end.planted).toMatchObject([{ paid_on: "2026-09-08" }]);
      expect(end.asked).toEqual([]);
      for (const order of [[september, b, a], [a, september, b], [b, september, a], [a, b, september], [b, a, september]]) expect(stateAfter(order, [a, b])).toEqual(end);
    }
  });

  it("any set of payments and closes ends the same in any order", () => {
    const payment = fc.record({
      what: fc.constant("payment" as const),
      day: fc.oneof(fc.integer({ min: 0, max: 60 }), fc.integer({ min: 5, max: 14 })),
      amount: fc.constantFrom(0 as const, 1 as const),
      hand: fc.boolean(),
      where: fc.constantFrom("header" as const, "line" as const, "both" as const, "none" as const),
      after: fc.integer({ min: 0, max: 5 }),
      undated: fc.boolean(),
    });
    const example = fc
      .array(payment, { minLength: 1, maxLength: 3 })
      // A receipt and a hand entry of one amount within the bank's posting days are one payment, by their own rule.
      .filter((ps) => ps.every((a, i) => ps.slice(i + 1).every((b) => a.amount !== b.amount || a.hand === b.hand || Math.abs(a.day - b.day) > 10)))
      // The same hand entry twice is one.
      .filter((ps) => ps.every((a, i) => ps.slice(i + 1).every((b) => !a.hand || a.amount !== b.amount || a.day !== b.day)))
      .chain((payments) => {
        // One no close prints has its line judged by its own close alone: a later close that came first leaves it with none.
        const docs: Doc[] = [september, ...(payments.some((p) => p.where === "none") ? [] : [october]), ...payments];
        return fc.record({ payments: fc.constant(payments), docs: fc.constant(docs), order: fc.shuffledSubarray(docs, { minLength: docs.length, maxLength: docs.length }) });
      });
    fc.assert(
      fc.property(example, ({ payments, docs, order }) => {
        expect(stateAfter(order, payments)).toEqual(stateAfter(docs, payments));
      }),
      { numRuns: 20 }
    );
  }, 60_000);
});
