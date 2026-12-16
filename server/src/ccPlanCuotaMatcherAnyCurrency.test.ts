import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { clearAggregationCache } from "./cacheRegistry.js";
import {
  ccExpenseLineCategoryTarget,
  installmentPurchaseSiblingStatementLines,
  listStatementLineIdsForPurchaseKey,
  resolveCcExpensePurchaseKey,
} from "./ccExpenseCategories.js";
import { db } from "./db.js";
import { toMinorIn } from "./displayUnits.js";

/**
 * The cuota matcher reads one rule for every currency: two same-day, same-merchant, same-count
 * plans of a currency other than pesos (US$120/6 and US$300/6 on a peso card's dollar side; €120/6
 * and €300/6 on a euro card) are told apart by their cuotas, so a line's purchase lines and its
 * look-alike siblings hold one plan each.
 */

const TAG = "vitest-plan-matcher-any-currency";
const cards: number[] = [];

function makeCard(issuer: string, last4: string): number {
  const leaf = db
    .prepare(`SELECT id FROM asset_groups WHERE slug LIKE '%__credit_card' OR slug LIKE 'credit_cards__%' LIMIT 1`)
    .get() as { id: number } | undefined;
  if (!leaf) throw new Error("no credit-card asset group in the test database");
  const id = Number(
    db
      .prepare(`INSERT INTO accounts (asset_group_id, name, notes, import_key) VALUES (?, ?, ?, ?)`)
      .run(leaf.id, `Vitest · ${TAG} ${issuer}`, TAG, `credit_card_master|${issuer}|${TAG}-${last4}`).lastInsertRowid
  );
  db.prepare(
    `INSERT INTO credit_card_account_config (account_id, card_last4, billing_cycle_start_day, billing_cycle_end_day, issuer)
     VALUES (?, ?, 16, 15, ?)`
  ).run(id, last4, issuer);
  cards.push(id);
  return id;
}

type Fixture = {
  /** Per plan: its cuota-01 line (paid against it) and its 00/6 line (no payment row). */
  plans: { id: number; total: number; billed: number; preamble: number }[];
};

/** Two statement plans of one card in `currency`, same day, merchant and count, totals 120 and 300. */
function twoPlans(accountId: number, currency: string, cardGroup: string): Fixture {
  const merchant = `VITEST TWO PLANS ${currency.toUpperCase()}`;
  const statementId = Number(
    db
      .prepare(
        `INSERT INTO cc_statements (account_id, card_group, source_pdf, statement_date, period_from, period_to, currency, layout)
         VALUES (?, ?, ?, '15/08/2026', '16/07/2026', '15/08/2026', ?, 'compact')`
      )
      .run(accountId, cardGroup, `${TAG}-${currency}.pdf`, currency).lastInsertRowid
  );
  const insPlan = db.prepare(
    `INSERT INTO cc_installment_purchases (
       account_id, card_group, canonical_row_id, purchase_date, total_amount_minor, currency, cuotas_totales,
       merchant, description_merged, source
     ) VALUES (?, ?, ?, '2026-07-20', ?, ?, 6, ?, ?, 'pdf')`
  );
  const insLine = db.prepare(
    `INSERT INTO cc_statement_lines (
       statement_id, merchant, description_merged, amount_minor, currency, installment_flag,
       nro_cuota_current, nro_cuota_total, cuota_amount_minor, transaction_date, parser_row_id
     ) VALUES (?, ?, ?, ?, ?, 1, ?, 6, ?, '20/07/2026', ?)`
  );
  const insPayment = db.prepare(
    `INSERT INTO cc_installment_payments (purchase_id, pay_by_date, amount_minor, currency, cuota_current, cuota_total, parser_row_id, statement_period_month)
     VALUES (?, '2026-09-10', ?, ?, 1, 6, ?, '2026-08')`
  );
  return {
    plans: [120, 300].map((total) => {
      const cuota = total / 6;
      const id = Number(insPlan.run(accountId, cardGroup, `${TAG}-${currency}-${total}`, toMinorIn(total, currency), currency, merchant, merchant).lastInsertRowid);
      const billedPrid = `${TAG}-${currency}-${total}-01`;
      const billed = Number(insLine.run(statementId, merchant, merchant, toMinorIn(total, currency), currency, 1, toMinorIn(cuota, currency), billedPrid).lastInsertRowid);
      insPayment.run(id, toMinorIn(cuota, currency), currency, billedPrid);
      const preamble = Number(
        insLine.run(statementId, merchant, merchant, toMinorIn(total, currency), currency, 0, toMinorIn(cuota, currency), `${TAG}-${currency}-${total}-00`).lastInsertRowid
      );
      return { id, total, billed, preamble };
    }),
  };
}

let dollars: Fixture;
let euros: Fixture;

beforeAll(() => {
  dollars = twoPlans(makeCard("santander", "7101"), "usd", "INTL");
  euros = twoPlans(makeCard("euronova", "7102"), "eur", "EURONOVA");
  clearAggregationCache();
});

afterAll(() => {
  for (const id of cards) {
    db.prepare(
      `DELETE FROM cc_installment_payments WHERE purchase_id IN (SELECT id FROM cc_installment_purchases WHERE account_id = ?)`
    ).run(id);
    db.prepare(`DELETE FROM cc_installment_purchases WHERE account_id = ?`).run(id);
    db.prepare(`DELETE FROM cc_statement_lines WHERE statement_id IN (SELECT id FROM cc_statements WHERE account_id = ?)`).run(id);
    db.prepare(`DELETE FROM cc_statements WHERE account_id = ?`).run(id);
    db.prepare(`DELETE FROM credit_card_account_config WHERE account_id = ?`).run(id);
    db.prepare(`DELETE FROM accounts WHERE id = ?`).run(id);
  }
  clearAggregationCache();
});

describe.each([
  ["a peso card's dollar plans", () => dollars],
  ["a euro card's euro plans", () => euros],
])("two same-identity plans of different totals: %s", (_label, fixture) => {
  it("keys each plan's lines apart and lists only its own lines for a category", () => {
    const [small, large] = fixture().plans;
    expect(resolveCcExpensePurchaseKey(small!.billed)).not.toBe(resolveCcExpensePurchaseKey(large!.billed));
    expect(listStatementLineIdsForPurchaseKey(small!.billed)).toEqual([small!.billed, small!.preamble]);
    expect(listStatementLineIdsForPurchaseKey(large!.billed)).toEqual([large!.billed, large!.preamble]);
    expect([...ccExpenseLineCategoryTarget(small!.billed).lineCategoryRowIds]).toEqual([small!.billed, small!.preamble]);
    expect([...ccExpenseLineCategoryTarget(large!.billed).lineCategoryRowIds]).toEqual([large!.billed, large!.preamble]);
  });

  it("a line with no payment row takes as siblings only the lines of its own plan", () => {
    const [small, large] = fixture().plans;
    expect(installmentPurchaseSiblingStatementLines(small!.preamble)).toEqual({
      line_ids: [small!.billed, small!.preamble],
      ambiguous_plan_ids: null,
    });
    expect(installmentPurchaseSiblingStatementLines(large!.preamble)).toEqual({
      line_ids: [large!.billed, large!.preamble],
      ambiguous_plan_ids: null,
    });
  });
});
