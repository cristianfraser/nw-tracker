import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loanPaymentMoneySql } from "./deptoDividendosLedger.js";
import { db } from "./db.js";
import { loanAccountImportKey, propertyAccountImportKey } from "./accountIdentityKeys.js";
import { propertyLoanPairs } from "./accountRoles.js";
import { clearAggregationCache } from "./cacheRegistry.js";
import {
  deptoPaymentHumanNote,
  insertLoanPaymentRow,
  loanPaymentColumnsFromPaymentRow,
  upsertPropertyAppraisalUf,
  type DeptoDividendosPaymentRow,
} from "./deptoDividendosLedger.js";
import { InputError } from "./inputError.js";
import { setLoanFields } from "./mortgageCompleteness.js";
import { commitMortgagePayment } from "./mortgagePaymentCreate.js";
import { editMortgagePaymentMinimum } from "./mortgagePaymentMinimumEdit.js";

/**
 * Correcting a stored cuota's minimum (`editMortgagePaymentMinimum`) on a synthetic property and
 * loan far in the past: a hand-logged cuota's principal is split again from the new minimum (same
 * total, same balance), a portal cuota only changes its minimum, a prepago is refused. Cleaned up.
 */
const UF = 40_000;
const FIXTURE_UF = ["1991-01-10", "1991-02-11", "1991-03-11", "1991-04-10"];
const KEY = "vitest_min_edit";

type Leg = { leg: string; min_payment: number | null; principal: number | null; extra_principal: number | null; balance_after: number | null };

function row(overrides: Partial<DeptoDividendosPaymentRow>): DeptoDividendosPaymentRow {
  return {
    cuota: "1",
    occurred_on: "1991-02-11",
    amount_clp: 0,
    credito_restante_uf: null,
    min_uf: null,
    max_uf: null,
    amortizacion_clp: null,
    amortizacion_ext_clp: null,
    interes_clp: null,
    incendio_clp: null,
    desgravamen_clp: null,
    ...overrides,
  };
}

describe("editMortgagePaymentMinimum", () => {
  let prop = 0;
  let loan = 0;
  const insertedUf: string[] = [];
  let skip = false;

  const legs = (cuota: string) =>
    db
      .prepare(`SELECT p.leg, ${loanPaymentMoneySql()} FROM loan_payments p WHERE p.loan_account_id = ? AND p.cuota = ? ORDER BY p.leg`)
      .all(loan, cuota) as Leg[];

  beforeAll(() => {
    // A DB with a depto of its own (a dev copy) keeps it; the fixture runs on the lean test DB.
    skip = propertyLoanPairs().length > 0;
    if (skip) return;
    for (const d of FIXTURE_UF) {
      if (!db.prepare(`SELECT 1 FROM uf_daily WHERE date = ?`).get(d)) {
        db.prepare(`INSERT INTO uf_daily (date, clp_per_uf) VALUES (?, ?)`).run(d, UF);
        insertedUf.push(d);
      }
    }
    const group = (slug: string) => (db.prepare(`SELECT id FROM asset_groups WHERE slug = ?`).get(slug) as { id: number }).id;
    const ins = db.prepare(`INSERT INTO accounts (asset_group_id, name, notes, import_key) VALUES (?, ?, 'vitest', ?)`);
    prop = Number(ins.run(group("real_estate__property"), "Min edit", propertyAccountImportKey(KEY)).lastInsertRowid);
    loan = Number(ins.run(group("liabilities__mortgage"), "Min edit loan", loanAccountImportKey(KEY)).lastInsertRowid);
    upsertPropertyAppraisalUf(prop, "1991-01-10", 6000);
    const insMov = db.prepare(`INSERT INTO movements (account_id, amount_minor, currency, occurred_on, note, flow_kind) VALUES (?, ?, 'clp', ?, ?, ?)`);
    const imported: DeptoDividendosPaymentRow[] = [
      row({ cuota: "pie", occurred_on: "1991-01-10", amount_clp: 72_000_000, credito_restante_uf: 4200 }),
      row({
        cuota: "1",
        occurred_on: "1991-02-11",
        amount_clp: 1_215_000,
        credito_restante_uf: 3000,
        amortizacion_clp: 558_400,
        amortizacion_ext_clp: 0,
        interes_clp: 616_500,
        incendio_clp: 20_050,
        desgravamen_clp: 20_050,
        min_uf: 30,
        max_uf: 80,
      }),
    ];
    for (const r of imported) {
      const p = insMov.run(prop, r.amount_clp, r.occurred_on, deptoPaymentHumanNote("property", r.cuota, false), null);
      insertLoanPaymentRow({ movement_id: Number(p.lastInsertRowid), loan_account_id: loan, leg: "property", origin: "import", ...loanPaymentColumnsFromPaymentRow(r) });
      if (r.cuota !== "pie") {
        const m = insMov.run(loan, r.amount_clp, r.occurred_on, deptoPaymentHumanNote("loan", r.cuota, false), "pago_cuota_hipotecario");
        insertLoanPaymentRow({ movement_id: Number(m.lastInsertRowid), loan_account_id: loan, leg: "loan", origin: "import", ...loanPaymentColumnsFromPaymentRow(r) });
      }
    }
    setLoanFields(loan, { payment_type: "variable" });
    // Cuota 2 through the payment form: split off its minimum of 11 UF.
    commitMortgagePayment(loan, {
      occurred_on: "1991-03-11",
      pago_clp: 812_000,
      interes_clp: 312_000,
      incendio_clp: 40_000,
      desgravamen_clp: 4_000,
      cuota: "2",
      min_uf: 11,
      max_uf: 80,
      credito_restante_uf: 2988.6,
    });
    // Cuota 3 through the form with an explicit extra principal: its split is not its minimum's.
    commitMortgagePayment(loan, {
      occurred_on: "1991-04-10",
      pago_clp: 812_000,
      interes_clp: 312_000,
      incendio_clp: 40_000,
      desgravamen_clp: 4_000,
      cuota: "3",
      min_uf: 11,
      max_uf: 80,
      amortizacion_ext_clp: 100_000,
    });
    clearAggregationCache();
  });

  afterAll(() => {
    if (skip) return;
    for (const id of [prop, loan]) {
      db.prepare(`DELETE FROM movements WHERE account_id = ?`).run(id);
      db.prepare(`DELETE FROM valuations WHERE account_id = ?`).run(id);
      db.prepare(`DELETE FROM accounts WHERE id = ?`).run(id);
    }
    for (const d of insertedUf) db.prepare(`DELETE FROM uf_daily WHERE date = ?`).run(d);
    clearAggregationCache();
  });

  it("splits a hand-logged cuota's principal again from the new minimum, keeping its total and balance", () => {
    if (skip) return;
    const before = legs("2");
    const total = (l: Leg) => (l.principal ?? 0) + (l.extra_principal ?? 0);
    const result = editMortgagePaymentMinimum(loan, "2", 10);
    expect(result.resplit).toBe(true);
    const after = legs("2");
    expect(after.map((l) => l.leg)).toEqual(["loan", "property"]);
    for (const l of after) {
      expect(l.min_payment).toBe(10);
      expect(total(l)).toBe(total(before[0]!));
      expect(l.balance_after).toBe(before[0]!.balance_after);
      expect(l.principal).toBe(result.principal_pay);
      expect(l.extra_principal).toBe(result.extra_principal_pay);
    }
    // A lower minimum leaves less scheduled principal, so more of the same pesos is extra.
    expect(after[0]!.extra_principal ?? 0).toBeGreaterThan(before[0]!.extra_principal ?? 0);
  });

  it("keeps the split of a hand-logged cuota whose extra principal was stated, changing only its minimum", () => {
    if (skip) return;
    const before = legs("3");
    const result = editMortgagePaymentMinimum(loan, "3", 10);
    expect(result.resplit).toBe(false);
    expect(legs("3")).toEqual(before.map((l) => ({ ...l, min_payment: 10 })));
  });

  it("changes only the minimum of a cuota the lender's portal wrote", () => {
    if (skip) return;
    const before = legs("1");
    const result = editMortgagePaymentMinimum(loan, "1", 31);
    expect(result.resplit).toBe(false);
    expect(legs("1")).toEqual(before.map((l) => ({ ...l, min_payment: 31 })));
  });

  it("refuses a prepago, a cuota not on file and a minimum that is not positive", () => {
    if (skip) return;
    expect(() => editMortgagePaymentMinimum(loan, "pie", 10)).toThrow(InputError);
    expect(() => editMortgagePaymentMinimum(loan, "9", 10)).toThrow(InputError);
    expect(() => editMortgagePaymentMinimum(loan, "1", 0)).toThrow(InputError);
    expect(() => editMortgagePaymentMinimum(prop, "1", 10)).toThrow(InputError);
  });
});
