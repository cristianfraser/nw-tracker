import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "./db.js";
import { buildBillingDetailByMonthWithOwed, buildFacturaciones, facturadoOtherStreamIn } from "./ccBillingViews.js";
import { cardPayments, upcomingPaymentRows } from "./dashboardCcUpcomingPayments.js";
import { insertLines } from "./cards/lineWrites.js";
import type { CcListingLine } from "./ccWebPasteParse.js";
import { toMinorIn } from "./displayUnits.js";
import { createTempCardMaster, deleteTempCardMaster } from "./test/tempCardMaster.js";

/**
 * The open month's clamp shapes only the displayed facturado (docs/history/card-statement-streams-plan.md:
 * each stream clamped at zero on its own, the primary statement's rule per stream). What the cycle
 * nets to, a credit included, is what the balance and «Upcoming» read. An open June on a
 * Santander card: May closed by its peso statement (10.000 pesos billed, a dollar statement of
 * nothing); June's cycle so far nets a peso refund and a dollar refund.
 */
describe("the open-month clamp is display only", () => {
  let accountId = 0;
  const listing = (iso: string, merchant: string, amount: number, currency = "clp"): CcListingLine => ({
    transaction_date: iso,
    merchant,
    currency,
    amount,
    raw_line: `vitest-clamp ${merchant}`,
  });
  const statement = (source: string, currency: string, monto: number) =>
    db
      .prepare(
        `INSERT INTO cc_statements (account_id, card_group, source_pdf, statement_date, period_from, period_to, card_last4, layout, currency, monto_facturado_minor)
         VALUES (?, 'santander', ?, '20/05/2026', '21/04/2026', '20/05/2026', '7403', 'compact', ?, ?)`
      )
      .run(accountId, source, currency, toMinorIn(monto, currency));

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-06-10T15:00:00Z"));
    accountId = createTempCardMaster({ issuer: "santander", last4: "7403", key: "vitest-open-month-clamp" });
    statement("vitest-clamp 2026-05-20 clp.pdf", "clp", 10_000);
    statement("vitest-clamp 2026-05-20 usd.pdf", "usd", 0);
    const lines = [
      listing("2026-06-02", "FARMACIA CLAMP", 5_000),
      listing("2026-06-04", "NOTA DE CREDITO", -7_000),
      listing("2026-06-03", "CLOUD CLAMP", 10, "usd"),
      listing("2026-06-05", "NOTA DE CREDITO", -30, "usd"),
    ];
    expect(insertLines(accountId, { lines, errors: [] }, "cc_web_paste").inserted).toBe(4);
  });
  afterEach(() => {
    deleteTempCardMaster(accountId);
    vi.useRealTimers();
  });

  it("the facturación row shows each stream clamped at zero", () => {
    const june = buildFacturaciones(accountId, []).find((f) => f.billing_month === "2026-06")!;
    expect(june.is_open_month).toBe(true);
    expect(june.facturado).toBe(0);
    expect(facturadoOtherStreamIn(june, "usd")!.amount).toBe(0);
    expect(june.facturado_total).toBe(0);
    const juneRow = buildBillingDetailByMonthWithOwed(accountId, []).rows.find((r) => r.billing_month === "2026-06")!;
    expect(juneRow.total_facturado).toBe(0);
  });

  it("the balance per stream carries what the cycle nets to, credits included", () => {
    const { owedByMonth } = buildBillingDetailByMonthWithOwed(accountId, []);
    // May's 10.000 pesos rolled into June with the cycle's −2.000 pesos and −20 dollars.
    expect(owedByMonth.get("2026-06")).toEqual({ clp: 8_000, usd: -20 });
  });

  it("«Upcoming» owes the closed bill less the open cycle's credits, and nothing more on the open one", () => {
    const facturaciones = buildFacturaciones(accountId, []);
    const payments = cardPayments(accountId, facturaciones);
    expect(payments.open_net).toEqual({ clp: -2_000, usd: -20 });
    expect(payments.open_credits).toEqual({ clp: 7_000, usd: 30 });
    const rows = upcomingPaymentRows(facturaciones, payments, "2026-06-10", "clp", () => 1_000);
    // May: 10.000 − the 7.000 refund. June: 5.000 of charges — its −2.000 net plus the 7.000 of credit
    // the closed bill used. Dollars: May billed none, June nets −20: nothing owed.
    expect(rows.map((r) => [r.billing_month, r.owed])).toEqual([
      ["2026-05", { clp: 3_000, usd: 0 }],
      ["2026-06", { clp: 5_000, usd: 0 }],
    ]);
  });
});
