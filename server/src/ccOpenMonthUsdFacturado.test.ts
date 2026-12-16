import { afterEach, describe, expect, it } from "vitest";
import { db } from "./db.js";
import { toMinorIn } from "./displayUnits.js";
import {
  debtFrameFxDateIso,
  openCycleChargesByStream,
  openCyclePaymentsByStream,
  streamsFrameSum,
} from "./ccBillingBalances.js";
import { storedPairRate } from "./rates.js";
import { listCcStatementsForAccount } from "./ccStatementsDb.js";
import { VITEST_SANTANDER_CC_MASTER_NOTES } from "./test/vitestDbSeed.js";

/**
 * Manually-entered USD purchases in the open cycle must surface as their own US$ facturado
 * component (so the chart shows the CLP + US$ stacked bars), not get lumped into facturado_clp.
 */
describe("the open cycle by stream (dollars)", () => {
  const stmts: number[] = [];
  afterEach(() => {
    for (const sid of stmts.splice(0)) {
      db.prepare(`DELETE FROM cc_statement_lines WHERE statement_id = ?`).run(sid);
      db.prepare(`DELETE FROM cc_statements WHERE id = ?`).run(sid);
    }
  });

  it("sums open-cycle non-frame (amount_usd, no CLP) lines in USD and CLP, leaving CLP lines out", () => {
    const master = db
      .prepare(`SELECT id FROM accounts WHERE notes = ?`)
      .get(VITEST_SANTANDER_CC_MASTER_NOTES) as { id: number } | undefined;
    if (!master) return;

    db.prepare(
      `INSERT INTO cc_statements (account_id, card_group, source_pdf, statement_date, period_from, period_to, currency)
       VALUES (?, 'santander', 'import:web-paste|open|2026-09|clp', '20/09/2026', '21/08/2026', '20/09/2026', 'clp')`
    ).run(master.id);
    const sid = (db.prepare(`SELECT last_insert_rowid() AS id`).get() as { id: number }).id;
    stmts.push(sid);
    const billingMonth = listCcStatementsForAccount(master.id).find((s) => s.id === sid)?.billing_month;
    if (!billingMonth) return;

    const addLine = (merchant: string, clp: number | null, usd: number | null) =>
      db
        .prepare(
          `INSERT INTO cc_statement_lines (statement_id, merchant, amount_minor, currency, orig_currency, installment_flag, transaction_date, dedupe_key)
           VALUES (?, ?, ?, ?, ?, 0, '25/08/2026', ?)`
        )
        .run(sid, merchant, toMinorIn((usd ?? clp)!, usd != null ? "usd" : "clp"), usd != null ? "usd" : "clp", usd != null ? "usd" : null, `vitest-openusd-${merchant}`);

    // `amount_clp = 0` is what the importer actually stores for a non-frame line (the CSV cell is
    // empty and `Number("") === 0`); NULL only arises from the one-off web-paste USD backfill.
    // Both shapes mean "no CLP amount" and must count toward the US$ split.
    addLine("ANTHROPIC USD", 0, 100); // non-frame USD charge, importer shape
    addLine("APPLE USD", null, 50); // non-frame USD charge, backfill shape
    addLine("JUMBO CLP", 30_000, null); // domestic CLP charge → excluded

    const usdStream = openCycleChargesByStream(master.id, billingMonth).get("usd");
    const res = { usd: usdStream?.native ?? 0, clp: usdStream?.frame ?? 0 };
    // Only the two non-frame lines (100 + 50), never the CLP 3x.xxx, count toward the USD split.
    expect(res.usd).toBe(150);
    expect(res.clp).toBeGreaterThan(0); // 150 USD × FX
  });

  it("excludes PAGO / ABONO DE DIVISAS from the split; the balance roll (charges − payments) still nets them", () => {
    const master = db
      .prepare(`SELECT id FROM accounts WHERE notes = ?`)
      .get(VITEST_SANTANDER_CC_MASTER_NOTES) as { id: number } | undefined;
    if (!master) return;

    db.prepare(
      `INSERT INTO cc_statements (account_id, card_group, source_pdf, statement_date, period_from, period_to, currency)
       VALUES (?, 'santander', 'import:web-paste|open|2026-10|clp', '20/10/2026', '21/09/2026', '20/10/2026', 'clp')`
    ).run(master.id);
    const sid = (db.prepare(`SELECT last_insert_rowid() AS id`).get() as { id: number }).id;
    stmts.push(sid);
    const billingMonth = listCcStatementsForAccount(master.id).find((s) => s.id === sid)?.billing_month;
    if (!billingMonth) return;

    const addLine = (merchant: string, clp: number | null, usd: number | null) =>
      db
        .prepare(
          `INSERT INTO cc_statement_lines (statement_id, merchant, amount_minor, currency, orig_currency, installment_flag, transaction_date, dedupe_key)
           VALUES (?, ?, ?, ?, ?, 0, '25/09/2026', ?)`
        )
        .run(sid, merchant, toMinorIn((usd ?? clp)!, usd != null ? "usd" : "clp"), usd != null ? "usd" : "clp", usd != null ? "usd" : null, `vitest-openusd2-${merchant}`);

    addLine("ANTHROPIC USD", 0, 100); // non-frame charge → in the split
    addLine("APPLE REFUND USD", 0, -10); // refund = negative consumption → nets in the split
    addLine("ABONO DE DIVISAS", 0, -697.63); // payment of the PRIOR USD facturación → excluded
    addLine("JUMBO CLP", 30_000, null); // domestic charge → CLP side only
    addLine("PAGO", -923_815, null); // payment of the PRIOR CLP facturación → excluded

    const fx = storedPairRate("usd", "clp", 
      debtFrameFxDateIso(master.id, "20/10/2026")
    )?.mid;
    expect(fx).toBeGreaterThan(0);
    const usdClp = (usd: number) => Math.round(usd * fx!);

    // USD split: charges + refunds only — never the divisas abono (was −US$xxx,xx on ·0781 2026-08).
    const usdStream = openCycleChargesByStream(master.id, billingMonth).get("usd");
    const res = { usd: usdStream?.native ?? 0, clp: usdStream?.frame ?? 0 };
    expect(res.usd).toBeCloseTo(90, 6);
    expect(res.clp).toBe(usdClp(100) + usdClp(-10));

    // Charges side of the roll: CLP + USD consumption, no payment lines.
    const charges = streamsFrameSum(openCycleChargesByStream(master.id, billingMonth));
    expect(charges).toBe(30_000 + usdClp(100) + usdClp(-10));

    // Payments side: the CLP PAGO plus the divisas abono at the SAME per-line FX valuation,
    // so charges − payments equals the signed sum of every line (the roll is preserved).
    const payments = streamsFrameSum(openCyclePaymentsByStream(master.id, billingMonth));
    expect(payments).toBe(923_815 + Math.abs(usdClp(-697.63)));
    expect(charges - payments).toBe(
      30_000 - 923_815 + usdClp(100) + usdClp(-10) + usdClp(-697.63)
    );
  });
});
