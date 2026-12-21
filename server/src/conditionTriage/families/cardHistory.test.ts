/**
 * `card-history:` on synthetic fixtures (docs/card-triage-plan.md §3): a closed facturación whose
 * statement prints a cuota no plan is paid against, the slice cut around it and the rule that names
 * the line; then the plan side, a plan cuota no printed line stands for.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db } from "../../db.js";
import { cardHistoryFamily, type CardHistorySlice } from "./cardHistory.js";
import { familyRules } from "./index.js";

const LAST4 = "8824";
let account = 0;
let lineId = 0;
let key = "";

beforeAll(() => {
  const bucket = db.prepare(`SELECT id FROM asset_groups WHERE slug IN ('credit_card', 'credit_cards__credit_card') LIMIT 1`).get() as { id: number };
  const importKey = `credit_card_master|santander|vitest-triage-history-${LAST4}`;
  account = Number(
    db.prepare(`INSERT INTO accounts (asset_group_id, name, notes, import_key) VALUES (?, ?, ?, ?)`).run(bucket.id, "vitest triage card history", importKey, importKey).lastInsertRowid
  );
  db.prepare(
    `INSERT INTO credit_card_account_config (account_id, billing_cycle_start_day, billing_cycle_end_day, card_last4, issuer) VALUES (?, 21, 20, ?, 'santander')`
  ).run(account, LAST4);
  const statementId = Number(
    db
      .prepare(
        `INSERT INTO cc_statements (account_id, card_group, source_pdf, statement_date, period_from, period_to, card_last4, layout, currency, monto_facturado_minor)
         VALUES (?, 'santander', 'vitest triage history 2024-05-20.pdf', '20/05/2024', '21/04/2024', '20/05/2024', ?, 'compact', 'clp', 33333)`
      )
      .run(account, LAST4).lastInsertRowid
  );
  lineId = Number(
    db
      .prepare(
        `INSERT INTO cc_statement_lines (statement_id, transaction_date, merchant, amount_minor, currency, installment_flag, nro_cuota_current, nro_cuota_total, cuota_amount_minor, dedupe_key, parser_row_id)
         VALUES (?, '02/03/2024', 'VITEST TRIAGE CUOTAS', 99999, 'clp', 1, 2, 3, 33333, 'vitest-triage-history', 'vitest-triage-history-row')`
      )
      .run(statementId).lastInsertRowid
  );
  key = `card-history:${account}:2024-05`;
});

afterAll(() => {
  db.prepare(`DELETE FROM cc_billing_month_metrics WHERE account_id = ?`).run(account);
  db.prepare(`DELETE FROM valuations WHERE account_id = ?`).run(account);
  db.prepare(`DELETE FROM cc_statements WHERE account_id = ?`).run(account);
  db.prepare(`DELETE FROM credit_card_account_config WHERE account_id = ?`).run(account);
  db.prepare(`DELETE FROM accounts WHERE id = ?`).run(account);
});

describe("card-history triage", () => {
  it("names the printed cuota no plan is paid against when it is the whole residual", () => {
    const slice = cardHistoryFamily.cutSlice(key);
    expect(slice.identity).toMatchObject({ billed: 33_333, cuota_a_pagar: 0, unexplained: 33_333 });
    expect(slice.printed).toEqual([expect.objectContaining({ line_id: lineId, cuota: 33_333, plan_id: null })]);
    const { rules } = familyRules(key, 30, { now: new Date(), answers: [], fintual: null });
    expect(rules?.draft).toMatchObject({ verdict: "unknown", options: [], model: "rules" });
    expect(rules?.draft.evidence.map((e) => e.ref)).toContain(`cc_statement_lines:${lineId}`);
  });

  it("names a plan cuota no printed line stands for, and nothing when two fit", () => {
    const base: CardHistorySlice = {
      key: "card-history:1:2024-05",
      account: 1,
      billing_month: "2024-05",
      currency: "clp",
      identity: { billing_month: "2024-05", billed: 0, cuota_a_pagar: 5_000, cancelled: 0, unexplained: -5_000 },
      printed: [],
      unprinted_payments: [{ payment_id: 7, plan_id: 3, amount: 5_000, cuota_current: 4, cuota_total: 6 }],
    };
    expect(cardHistoryFamily.explain(base)?.draft.evidence.map((e) => e.ref)).toEqual(["cc_installment_payments:7", "cc_installment_purchases:3"]);
    const two = { ...base, unprinted_payments: [...base.unprinted_payments, { payment_id: 8, plan_id: 4, amount: 5_000, cuota_current: 1, cuota_total: 2 }] };
    expect(cardHistoryFamily.explain(two)).toBeNull();
  });
});
