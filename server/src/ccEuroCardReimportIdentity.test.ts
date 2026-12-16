import { minorAmountSql } from "./moneySql.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EMPTY_CARD_STATEMENT_HEADER, type CardCanonicalLine, type CardCanonicalStatement } from "nw-tracker-contracts";
import { clearAggregationCache } from "./cacheRegistry.js";
import { applyCanonicalCardStatements } from "./ccParsedStatementsApply.js";
import { db } from "./db.js";
import { assignFlowExpenseLineCategory } from "./expenseAssignmentWrites.js";
import { wipeVitestCcFixtureData } from "./test/vitestDbSeed.js";

/**
 * A line's re-import identity carries its amount in every currency (`ccLineIdentity`): two same-day
 * lines of one merchant on a euro card at different amounts are two identities, so a re-import that
 * prints them under new parser rows, in the other order, restates each on its own row and each keeps
 * the category filed on it.
 */

const IMPORT_KEY = "credit_card_master|euronova|vitest-euro-reimport";
const LAST4 = "4407";
const CLOSE = "2026-08-15";
const DAY = "2026-08-03";
const MERCHANT = "BOULANGERIE VITEST REIMPORT";
const ddmm = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;

function line(amount: number, id: string): CardCanonicalLine {
  return {
    kind: "card_purchase",
    transaction_date: DAY,
    posting_date: null,
    printed_transaction_date: ddmm(DAY),
    printed_posting_date: null,
    merchant: MERCHANT,
    description: MERCHANT,
    place: null,
    country: null,
    currency: "eur",
    amount,
    origin_amount: null,
    installment: null,
    origin_card_last4: null,
    cuota_purchase: null,
    document: {
      line_id: id,
      dedupe_key: id,
      section: "international_usd",
      raw_text: `${ddmm(DAY)} ${MERCHANT} ${amount}`,
      duplicate_across_statements: false,
    },
  } as CardCanonicalLine;
}

function statement(lines: CardCanonicalLine[]): CardCanonicalStatement {
  return {
    document: `vitest-euronova-reimport-${CLOSE}.pdf`,
    card_group: "EURONOVA",
    close: ddmm(CLOSE),
    period_from: ddmm("2026-07-16"),
    period_to: ddmm(CLOSE),
    pay_by: ddmm("2026-09-09"),
    card_last4: LAST4,
    card_product: "Euronova Classic",
    currency: "eur",
    layout: "international_usd",
    header: { ...EMPTY_CARD_STATEMENT_HEADER, compras_cargos: 130, monto_facturado: 130, deuda_total: 130 },
    lines,
  };
}

let cardId = 0;

function linesByAmount(): Map<number, { id: number; category: string | null }> {
  const rows = db
    .prepare(
      `SELECT l.id, ${minorAmountSql("l.amount_minor", "l.currency")} AS amount,
              (SELECT c.slug FROM flow_categories a JOIN cc_expense_categories c ON c.id = a.category_id
               WHERE a.flow_id = l.flow_id) AS category
       FROM cc_statement_lines l JOIN cc_statements s ON s.id = l.statement_id
       WHERE s.account_id = ?`
    )
    .all(cardId) as { id: number; amount: number; category: string | null }[];
  return new Map(rows.map((r) => [r.amount, { id: r.id, category: r.category }]));
}

beforeAll(() => {
  const bucket = db
    .prepare(`SELECT id FROM asset_groups WHERE slug IN ('credit_card', 'credit_cards__credit_card') LIMIT 1`)
    .get() as { id: number };
  cardId = Number(
    db
      .prepare(`INSERT INTO accounts (asset_group_id, name, notes, import_key) VALUES (?, 'Vitest · euro card re-import', ?, ?)`)
      .run(bucket.id, IMPORT_KEY, IMPORT_KEY).lastInsertRowid
  );
  db.prepare(
    `INSERT INTO credit_card_account_config (account_id, billing_cycle_start_day, billing_cycle_end_day, card_last4, issuer)
     VALUES (?, 16, 15, ?, 'euronova')`
  ).run(cardId, LAST4);
  const details = applyCanonicalCardStatements([statement([line(40, "vitest-reimport|a|0"), line(90, "vitest-reimport|a|1")])], {
    dryRun: false,
  });
  expect(details.problems).toEqual([]);
  clearAggregationCache();
});

afterAll(() => {
  wipeVitestCcFixtureData(IMPORT_KEY);
  db.prepare(`DELETE FROM credit_card_account_config WHERE account_id = ?`).run(cardId);
  db.prepare(`DELETE FROM accounts WHERE id = ?`).run(cardId);
  clearAggregationCache();
});

describe("a euro card's same-day lines of one merchant across a re-import", () => {
  it("restates each line on its own row, which keeps its own category", () => {
    const before = linesByAmount();
    assignFlowExpenseLineCategory({ lineId: before.get(40)!.id, source: "cc", unique: true, categorySlug: "food" });
    assignFlowExpenseLineCategory({ lineId: before.get(90)!.id, source: "cc", unique: true, categorySlug: "clothes" });

    // The re-import prints both under new parser rows, the larger first.
    const details = applyCanonicalCardStatements([statement([line(90, "vitest-reimport|b|0"), line(40, "vitest-reimport|b|1")])], {
      dryRun: false,
    });
    expect(details.problems).toEqual([]);
    clearAggregationCache();

    const after = linesByAmount();
    expect(after.get(40)).toEqual({ id: before.get(40)!.id, category: "food" });
    expect(after.get(90)).toEqual({ id: before.get(90)!.id, category: "clothes" });
  });
});
