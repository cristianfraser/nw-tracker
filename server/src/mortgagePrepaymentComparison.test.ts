import { afterAll, describe, expect, it } from "vitest";
import { getBenchmark } from "./benchmarkLevels.js";
import { loanAccountImportKey, propertyAccountImportKey } from "./accountIdentityKeys.js";
import { db } from "./db.js";
import {
  insertLoanPaymentRow,
  loanPaymentColumnsFromPaymentRow,
  upsertPropertyAppraisalUf,
  type DeptoDividendosPaymentRow,
} from "./deptoDividendosLedger.js";
import { recordPersonField } from "./loanFieldStatements.js";
import {
  computeMortgageGroupPrepaymentComparison,
  computeMortgagePrepaymentComparison,
  listMortgageExtraPayments,
} from "./mortgagePrepaymentComparison.js";
import { storedPairRate } from "./rates.js";

const NAME = "zz-prepayment-comparison-test";
const KEY = "zz_prepayment_comparison_test";
/** The fixture loan's own monthly rate: each regular cuota's interest is this share of the balance before it. */
const MONTHLY_RATE = 0.004;
const YEARLY = Math.pow(1 + MONTHLY_RATE, 12);

function cleanup(): void {
  db.prepare(`DELETE FROM accounts WHERE name = ?`).run(NAME);
}

function seed(withChargedPrepago = false, withPrincipalColumnPrepago = false): number {
  cleanup();
  const leaf = (slug: string) => (db.prepare(`SELECT id FROM asset_groups WHERE slug = ?`).get(slug) as { id: number }).id;
  const account = (group: string, importKey: string) =>
    Number(
      db
        .prepare(`INSERT INTO accounts (name, asset_group_id, import_key) VALUES (?, ?, ?)`)
        .run(NAME, leaf(group), importKey).lastInsertRowid
    );
  const propertyId = account("real_estate__property", propertyAccountImportKey(KEY));
  const accountId = account("liabilities__mortgage", loanAccountImportKey(KEY));
  // The loan's ledger (the property's rows): 1000 UF after the pie, two cuotas at the fixture rate.
  const uf = (date: string) => storedPairRate("uf", "clp", date)!.mid;
  const ledgerRow = (r: Partial<DeptoDividendosPaymentRow> & { cuota: string; occurred_on: string }) => {
    const row: DeptoDividendosPaymentRow = {
      amount_clp: 1,
      credito_restante_uf: null,
      min_uf: null,
      max_uf: null,
      amortizacion_clp: null,
      amortizacion_ext_clp: null,
      interes_clp: null,
      incendio_clp: null,
      desgravamen_clp: null,
      ...r,
    };
    const mid = Number(
      db
        .prepare(`INSERT INTO movements (account_id, amount_minor, currency, occurred_on) VALUES (?, ?, 'clp', ?)`)
        .run(propertyId, row.amount_clp, row.occurred_on).lastInsertRowid
    );
    insertLoanPaymentRow({ movement_id: mid, loan_account_id: accountId, leg: "property", origin: "import", ...loanPaymentColumnsFromPaymentRow(row) });
  };
  recordPersonField(accountId, "loan.charged_outside_balance", 0, "uf", "2025-05-01");
  upsertPropertyAppraisalUf(propertyId, "2025-05-01", 1500);
  ledgerRow({ cuota: "pie", occurred_on: "2025-05-01", amount_clp: 20_000_000, credito_restante_uf: 1000 });
  ledgerRow({
    cuota: "1",
    occurred_on: "2025-06-01",
    credito_restante_uf: 990,
    interes_clp: Math.round(1000 * MONTHLY_RATE * uf("2025-06-01")),
  });
  ledgerRow({
    cuota: "2",
    occurred_on: "2025-07-01",
    credito_restante_uf: 985,
    interes_clp: Math.round(990 * MONTHLY_RATE * uf("2025-07-01")),
  });
  const pay = (
    date: string,
    cuota: string,
    extra: number | null,
    opts: { leg?: string; prepagoInterest?: number; prepagoCharge?: number; principal?: number } = {}
  ) => {
    const prepago = opts.prepagoInterest != null;
    const amount = prepago
      ? (extra ?? 0) + (opts.principal ?? 0) + opts.prepagoInterest! + (opts.prepagoCharge ?? 0)
      : 1;
    const mid = Number(
      db
        .prepare(
          `INSERT INTO movements (account_id, amount_minor, currency, occurred_on, flow_kind) VALUES (?, ?, 'clp', ?, ?)`
        )
        .run(accountId, amount, date, prepago ? "prepago_parcial_hipotecario" : null).lastInsertRowid
    );
    db.prepare(
      `INSERT INTO loan_payments (movement_id, loan_account_id, leg, origin, cuota, loan_currency, payment_currency, principal_minor, extra_principal_minor, interest_minor, prepayment_charge_minor)
       VALUES (?, ?, ?, 'manual', ?, 'uf', 'clp', ?, ?, ?, ?)`
    ).run(
      mid,
      accountId,
      opts.leg ?? "loan",
      cuota,
      opts.principal ?? null,
      extra,
      opts.prepagoInterest ?? null,
      opts.prepagoCharge ?? null
    );
  };
  // The synthetic test DB prints the UF on the 1st of each month only.
  pay("2025-06-01", "1", 1_000_000);
  pay("2025-07-01", "2", 0);
  pay("2025-08-01", "prepago 1", 5_000_000, { prepagoInterest: 40_000 });
  if (withChargedPrepago) pay("2025-09-01", "prepago 2", 2_000_000, { prepagoInterest: 10_000, prepagoCharge: 30_000 });
  if (withPrincipalColumnPrepago) pay("2025-10-01", "prepago 3", null, { principal: 1_500_000, prepagoInterest: 5_000 });
  return accountId;
}

describe("mortgage prepayment comparison", () => {
  afterAll(cleanup);

  it("follows only the payments above the minimum on the mortgage's own rows", () => {
    const id = seed();
    expect(listMortgageExtraPayments(id).map((p) => [p.date, p.extra_clp, p.amortization_clp])).toEqual([
      ["2025-06-01", 1_000_000, 1_000_000],
      // A prepago's accrued interest would have been paid anyway: only its principal is above the minimum.
      ["2025-08-01", 5_000_000, 5_000_000],
    ]);
  });

  it("a prepago's bank charge is part of what was paid above the minimum, and pays nothing down; its interest is not", () => {
    const id = seed(true);
    expect(listMortgageExtraPayments(id).at(-1)).toEqual({
      date: "2025-09-01",
      cuota: "prepago 2",
      extra_clp: 2_030_000,
      amortization_clp: 2_000_000,
    });
  });

  it("a prepago's principal pays the loan down whichever column holds it", () => {
    const id = seed(false, true);
    expect(listMortgageExtraPayments(id).at(-1)).toEqual({
      date: "2025-10-01",
      cuota: "prepago 3",
      extra_clp: 1_500_000,
      amortization_clp: 1_500_000,
    });
  });

  it("the mortgage group's merged list reads Δ from the side of what was done, as each loan's", () => {
    const id = seed();
    const now = new Date("2026-09-01T15:00:00Z");
    const one = computeMortgagePrepaymentComparison({ accountId: id, benchmark: getBenchmark("uf")!, unit: "clp", now })!;
    const group = computeMortgageGroupPrepaymentComparison({ accountIds: [id], benchmark: getBenchmark("uf")!, unit: "clp", now })!;
    // The loan's rate beats the bare UF: prepaying came out ahead, positive on both lists.
    expect(group.totals.delta).toBeGreaterThan(0);
    expect(group.totals.delta).toBeCloseTo(group.totals.prepaid_value! - group.totals.invested_value!, 6);
    expect(group.totals.delta).toBeCloseTo(one.totals.delta!, 6);
    expect(group.rows.map((r) => r.delta)).toEqual(one.rows.map((r) => r.delta));
  });

  it("prepaid grows at the loan's own rate over the UF; invested in UF alone trails it by that rate", () => {
    const id = seed();
    const now = new Date("2026-09-01T15:00:00Z");
    const r = computeMortgagePrepaymentComparison({
      accountId: id,
      benchmark: getBenchmark("uf")!,
      unit: "clp",
      now,
    })!;
    expect(r.rows).toHaveLength(2);
    const amortization: Record<string, number> = { "1": 1_000_000, "prepago 1": 5_000_000 };
    for (const row of r.rows) {
      const days = (Date.parse("2026-09-01T00:00:00Z") - Date.parse(`${row.date}T00:00:00Z`)) / 86_400_000;
      // The whole extra is invested; only the amortization grows on the prepaid side.
      const share = amortization[row.cuota]! / row.extra;
      expect(row.prepaid_value! / row.invested_value!).toBeCloseTo(share * Math.pow(YEARLY, days / 365), 8);
    }
    // The loan's rate beats the bare UF: prepaying came out ahead, so Δ (prepaid − invested) is positive.
    expect(r.rows.find((row) => row.cuota === "1")!.delta!).toBeGreaterThan(0);
    expect(r.totals.extra).toBe(6_000_000);
    expect(r.totals.delta).toBeCloseTo(r.totals.prepaid_value! - r.totals.invested_value!, 6);
    expect(r.totals.irr_annualized).toBe(true);
    expect(r.totals.delta_pct).toBeCloseTo(r.totals.delta! / r.totals.prepaid_value!, 10);
  });

  it("without prepago interest, prepaying beats the UF alone by the loan's own rate", () => {
    const id = seed();
    db.prepare(
      `UPDATE loan_payments SET interest_minor = 0 WHERE cuota = 'prepago 1'
         AND movement_id IN (SELECT id FROM movements WHERE account_id = ?)`
    ).run(id);
    db.prepare(`UPDATE movements SET amount_minor = 5000000 WHERE account_id = ? AND flow_kind = 'prepago_parcial_hipotecario'`).run(id);
    const r = computeMortgagePrepaymentComparison({
      accountId: id,
      benchmark: getBenchmark("uf")!,
      unit: "clp",
      now: new Date("2026-09-01T15:00:00Z"),
    })!;
    // Prepaying earns the UF plus the loan's own rate: its IRR beats the UF alone by about that rate.
    const excess = (1 + r.totals.prepaid_irr_pct!) / (1 + r.totals.invested_irr_pct!) - 1;
    expect(excess).toBeCloseTo(YEARLY - 1, 3);
  });

  it("throws when a prepago's parts do not add up to its payment", () => {
    const id = seed();
    db.prepare(`UPDATE movements SET amount_minor = 9 WHERE account_id = ? AND flow_kind = 'prepago_parcial_hipotecario'`).run(id);
    expect(() => listMortgageExtraPayments(id)).toThrow(/parts add up to/);
  });

  it("is null for an account without payments above the minimum", () => {
    expect(
      computeMortgagePrepaymentComparison({ accountId: 999_999_999, benchmark: getBenchmark("uf")!, unit: "clp" })
    ).toBeNull();
  });
});
