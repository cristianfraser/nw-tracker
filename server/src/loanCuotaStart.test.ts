import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { bankAccountMovementsKind } from "nw-tracker-contracts";
import { propertyLoanPairs } from "./accountRoles.js";
import { clearAggregationCache } from "./cacheRegistry.js";
import { db } from "./db.js";
import { syncExpenseLinksNow } from "./expenseAssignmentWrites.js";
import { cachedFlowsExpenseLines } from "./flowsMortgageCarrying.js";
import { receiveIngest } from "./ingestHandlers.js";
import { declareLoanCuotaMatcher, setLoanCuotaLink } from "./loanCuotaLinks.js";
import { bankLines, previewLoanCuotaMatcher } from "./loanCuotaLinksPayload.js";
import { commitMortgagePayment } from "./mortgagePaymentCreate.js";
import { createPropertyByHand } from "./realEstateSetup.js";

/** Synthetic lender, days and amounts; each test runs in a transaction that is rolled back. */
const LENDER = "BANCO VITESTINICIO";

describe("which lines of the lender are tied to its loan: none from before its first cuota", { timeout: 60_000 }, () => {
  let loan = 0;
  let sent = 0;

  beforeEach((ctx) => {
    if (propertyLoanPairs().length > 0) ctx.skip();
    db.exec("BEGIN");
    for (const day of ["1996-01-10", "1996-02-10", "1996-05-10", "1996-06-10", "1996-07-10"]) {
      db.prepare(`INSERT OR REPLACE INTO uf_daily (date, clp_per_uf) VALUES (?, 30000)`).run(day);
      db.prepare(`INSERT OR REPLACE INTO fx_daily (date, clp_per_usd) VALUES (?, 400)`).run(day);
      db.prepare(`INSERT OR REPLACE INTO eur_daily (date, clp_per_eur) VALUES (?, 440)`).run(day);
      db.prepare(`INSERT INTO fx_rates (base, quote, date, mid, source) VALUES ('eur', 'usd', ?, 1.1, 'vitest')`).run(day);
    }
    const made = createPropertyByHand({
      name: "Vitest Inicio",
      opened_on: "1996-01-10",
      appraisal_currency: "clp",
      appraisal: 90_000_000,
      loan: { name: "Vitest Inicio Banco", currency: "clp", payment_currency: "clp", balance_loan: 60_000_000, equity_paid_pay: 30_000_000, payment_terms: { payment_type: "variable", cuota_day: 5 }, grace_cuotas: 0, charged_outside_balance_loan: 0 },
    });
    loan = made.loan_account_id ?? 0;
  });
  afterEach(() => {
    if (db.inTransaction) db.exec("ROLLBACK");
    clearAggregationCache();
  });

  const debits = (...rows: [date: string, amount: number, text?: string][]) => {
    const { status } = receiveIngest(
      bankAccountMovementsKind.kind,
      {
        account: { issuer: "santander", product: "checking", currency: "clp" },
        movements: rows.map(([date, amount, text]) => ({ date, description: text ?? LENDER, currency: "clp", amount: -amount, document_no: null, wire_reference: null })),
        rejected_rows: [],
      },
      { source: { channel: "file", ref: `vitest-inicio-${(sent += 1)}.xlsx`, fetched_at: "1996-08-01T15:00:00-03:00" } }
    );
    expect(status).toBe("applied");
  };
  const sync = () => {
    clearAggregationCache();
    syncExpenseLinksNow();
    clearAggregationCache();
  };
  const keyOf = (amount: number) => bankLines().find((l) => l.amount_clp === amount && l.merchant?.includes("VITESTINICIO"))!.purchase_key;
  const matcher = () => declareLoanCuotaMatcher(loan, bankLines().find((l) => l.merchant?.includes("VITESTINICIO"))!.account_id, LENDER);
  const cuota = (number: string, day: string, statedBalance = true) =>
    commitMortgagePayment(loan, { occurred_on: day, pago_clp: 500_000, interes_clp: 200_000, incendio_clp: 5_000, desgravamen_clp: 5_000, cuota: number, min_uf: 500_000, credito_restante_uf: statedBalance ? 59_710_000 : null });
  /** The tied lines, by amount. */
  const tied = () => {
    sync();
    return (
      db
        .prepare(`SELECT -m.amount_minor AS amount, k.status, k.link_source FROM loan_cuota_links k JOIN movements m ON m.flow_id = k.flow_id WHERE k.loan_account_id = ? ORDER BY m.occurred_on, m.id`)
        .all(loan) as { amount: number; status: string; link_source: string }[]
    ).map((r) => [r.amount, r.status, r.link_source]);
  };

  it("ties every line while the ledger states no cuota, and once it does drops the earlier ones a rule tied", () => {
    debits(["1996-04-02", 80_000], ["1996-05-10", 500_000], ["1996-06-10", 510_000]);
    matcher();
    expect(tied().map(([a]) => a)).toEqual([80_000, 500_000, 510_000]);
    cuota("1", "1996-05-10");
    const total = () => cachedFlowsExpenseLines().filter((l) => l.merchant?.includes("VITESTINICIO")).reduce((a, l) => a + l.amount_clp, 0);
    const before = total();
    expect(tied()).toEqual([[500_000, "linked", "auto"], [510_000, "linked", "auto"]]);
    expect(total()).toBe(before);
    expect(tied()).toHaveLength(2);
    expect(previewLoanCuotaMatcher(loan, keyOf(80_000)).lines).toEqual([]);
  });

  it("never touches what a person tied or refused, however early", () => {
    debits(["1996-04-02", 80_000], ["1996-04-03", 90_000], ["1996-05-10", 500_000]);
    matcher();
    cuota("1", "1996-05-10");
    setLoanCuotaLink(loan, keyOf(80_000), "linked");
    setLoanCuotaLink(loan, keyOf(90_000), "refused");
    expect(tied()).toEqual([[80_000, "linked", "manual"], [90_000, "refused", "manual"], [500_000, "linked", "auto"]]);
  });

  it("ties a cuota paid some days before the ledger's day", () => {
    debits(["1996-04-27", 500_000], ["1996-04-25", 80_000]);
    matcher();
    cuota("1", "1996-05-10");
    expect(tied()).toEqual([[500_000, "linked", "auto"]]);
  });

  it.each([
    { balance: "the lender's balance shows nothing was paid before it: months of grace", stated: true, ties: [500_000] },
    { balance: "the balance is the app's own, which proves nothing", stated: false, ties: [80_000, 500_000] },
  ])("a first cuota numbered 7 while nobody stated the loan's grace: $balance", ({ stated, ties }) => {
    debits(["1996-05-20", 80_000], ["1996-07-10", 500_000]);
    matcher();
    cuota("7", "1996-07-10", stated);
    db.prepare(`DELETE FROM loan_field_statements WHERE loan_account_id = ? AND field IN ('loan.grace_cuotas', 'loan.first_cuota_number')`).run(loan);
    expect(tied().map(([a]) => a)).toEqual(ties);
  });

  it("counts the cuotas a ledger that starts late lacks, by the number of its first", () => {
    debits(["1996-02-20", 80_000], ["1996-05-06", 490_000], ["1996-06-06", 495_000], ["1996-07-10", 500_000]);
    matcher();
    cuota("3", "1996-07-10");
    expect(tied().map(([a]) => a)).toEqual([490_000, 495_000, 500_000]);
  });
});
