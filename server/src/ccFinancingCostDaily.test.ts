import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { clearAggregationCache } from "./cacheRegistry.js";
import {
  ccFinancingCostBetweenInUnit,
  ccFinancingCostClpByDate,
  financingChargesByDateInUnit,
  type CcFinancingLineInput,
} from "./ccFinancingCostDaily.js";
import { db } from "./db.js";

/**
 * A card's P/L is what the bank charged it: section-3 lines (intereses, comisiones,
 * impuestos) are financing cost; purchases, payments and refunds are capital flow. Fixture
 * dates live in 2037 so they cannot collide with synthetic-DB data.
 */

let ccId: number | null = null;
let statementId: number | null = null;

beforeAll(() => {
  const ccLeaf = db
    .prepare(
      `SELECT id FROM asset_groups WHERE slug LIKE '%__credit_card' OR slug LIKE 'credit_cards__%' LIMIT 1`
    )
    .get() as { id: number } | undefined;
  if (!ccLeaf) return;

  ccId = Number(
    db
      .prepare(
        `INSERT INTO accounts (asset_group_id, name, notes, import_key)
         VALUES (?, 'Vitest · cc-financing card', 'vitest-ccfin', 'credit_card_master|santander|vitest-ccfin')`
      )
      .run(ccLeaf.id).lastInsertRowid
  );
  db.prepare(`INSERT INTO credit_card_account_config (account_id, card_last4, issuer) VALUES (?, NULL, 'santander')`).run(ccId);
  statementId = Number(
    db
      .prepare(
        `INSERT INTO cc_statements (account_id, card_group, source_pdf, statement_date, period_from, period_to, currency)
         VALUES (?, 'santander', 'vitest-ccfin.pdf', '22/04/2037', '25/03/2037', '22/04/2037', 'clp')`
      )
      .run(ccId).lastInsertRowid
  );
  const insLine = db.prepare(
    `INSERT INTO cc_statement_lines (statement_id, transaction_date, merchant, amount_minor, installment_flag, dedupe_key)
     VALUES (?, ?, ?, ?, 0, ?)`
  );
  insLine.run(statementId, "05/04/2037", "SUPERMERCADO X", 45000, "vitest-ccfin-buy");
  insLine.run(statementId, "12/04/2037", "INTERESES", 8300, "vitest-ccfin-int");
  insLine.run(statementId, "12/04/2037", "IMPTO. DECRETO LEY 3475", 1200, "vitest-ccfin-tax");
  insLine.run(statementId, "15/04/2037", "MONTO CANCELADO", -50000, "vitest-ccfin-pago");
  insLine.run(statementId, "18/04/2037", "NOTA DE CREDITO SUPERMERCADO X", -4500, "vitest-ccfin-nota");
  clearAggregationCache();
});

afterAll(() => {
  if (statementId != null) {
    db.prepare(`DELETE FROM cc_statement_lines WHERE statement_id = ?`).run(statementId);
    db.prepare(`DELETE FROM cc_statements WHERE id = ?`).run(statementId);
  }
  if (ccId != null) db.prepare(`DELETE FROM accounts WHERE id = ?`).run(ccId);
  clearAggregationCache();
});

describe("ccFinancingCostClpByDate", () => {
  it("counts only the bank's charges — purchases, payments and refunds are flow", () => {
    if (ccId == null) return;
    const byDate = ccFinancingCostClpByDate(ccId);
    // Intereses + impuesto share a charge date and add up.
    expect(byDate.get("2037-04-12")).toBe(9500);
    expect(byDate.get("2037-04-05")).toBeUndefined();
    expect(byDate.get("2037-04-15")).toBeUndefined();
    // A NOTA DE CREDITO matches the section-3 merchant patterns but is a refund, not a cost.
    expect(byDate.get("2037-04-18")).toBeUndefined();
  });

  it("sums over a half-open window", () => {
    if (ccId == null) return;
    expect(ccFinancingCostBetweenInUnit(ccId, "2037-03-31", "2037-04-30", "clp")).toBe(9500);
    // Exclusive lower bound, inclusive upper.
    expect(ccFinancingCostBetweenInUnit(ccId, "2037-04-12", "2037-04-30", "clp")).toBe(0);
    expect(ccFinancingCostBetweenInUnit(ccId, "2037-04-11", "2037-04-12", "clp")).toBe(9500);
    expect(ccFinancingCostBetweenInUnit(ccId, "2037-05-01", "2037-05-31", "clp")).toBe(0);
  });
});

describe("financingChargesByDateInUnit: a card billed in dollars with a euro side (frame usd)", () => {
  // An interest charge of US$12,50, a euro fee of €4 (US$4,40 in the statement frame), a purchase
  // (not financing) and the interest of a cuota plan, US$3, in the frame.
  const lines: CcFinancingLineInput[] = [
    { key: "a", iso: "2037-03-10", financing: true, frame_value: 12.5, amount: 12.5, currency: "usd" },
    { key: "a", iso: "2037-03-10", financing: true, frame_value: 12.5, amount: 12.5, currency: "usd" },
    { key: "b", iso: "2037-03-12", financing: true, frame_value: 4.4, amount: 4, currency: "eur" },
    { key: "c", iso: "2037-03-12", financing: false, frame_value: 80, amount: 80, currency: "usd" },
  ];
  const plans = [{ iso: "2037-03-01", interest: 3, currency: "usd" }];
  /** Debt-side stand-in rates: pesos per unit (a dollar 950, a euro 1 045). */
  const PESOS: Record<string, number> = { usd: 950, eur: 1045, clp: 1 };
  const toUnit = (unit: string) => (qty: number, from: string) => {
    if (from === unit) throw new Error(`asked to convert ${from} into itself`);
    return (qty * PESOS[from]!) / PESOS[unit]!;
  };

  it("in the frame the charges count as they are (each once), plan interest included, nothing converts", () => {
    const out = financingChargesByDateInUnit({
      lines,
      plans,
      frame: "usd",
      unit: "usd",
      toUnit: () => {
        throw new Error("the frame converts nothing");
      },
      what: "test card",
    });
    expect([...out.entries()]).toEqual([
      ["2037-03-10", 12.5],
      ["2037-03-12", 4.4],
      ["2037-03-01", 3],
    ]);
  });

  it("in pesos each charge converts from its own currency, the plan interest from the frame", () => {
    const out = financingChargesByDateInUnit({ lines, plans, frame: "usd", unit: "clp", toUnit: toUnit("clp"), what: "test card" });
    expect(out.get("2037-03-10")).toBeCloseTo(12.5 * 950, 6);
    expect(out.get("2037-03-12")).toBeCloseTo(4 * 1045, 6);
    expect(out.get("2037-03-01")).toBeCloseTo(3 * 950, 6);
  });

  it("in euros the euro fee counts as it is; a window through a day leaves later charges out", () => {
    const out = financingChargesByDateInUnit({
      lines,
      plans,
      frame: "usd",
      unit: "eur",
      toUnit: toUnit("eur"),
      throughYmd: "2037-03-11",
      what: "test card",
    });
    expect([...out.keys()]).toEqual(["2037-03-10", "2037-03-01"]);
    expect(out.get("2037-03-10")).toBeCloseTo((12.5 * 950) / 1045, 6);
  });

  it("a charge with no rate into the unit throws", () => {
    expect(() =>
      financingChargesByDateInUnit({ lines, plans, frame: "usd", unit: "clp", toUnit: () => null, what: "test card" })
    ).toThrow(/test card: no usd→clp rate on or before 2037-03-10/);
  });
});
