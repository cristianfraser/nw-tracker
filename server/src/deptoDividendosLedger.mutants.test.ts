import { describe, expect, it } from "vitest";
import { assertDeptoPrepagoSequencing, deptoLedgerChronoCompare } from "./deptoDividendosLedger.js";

type Key = { occurred_on: string; credito_restante_uf: number | null; cuota: string };
const k = (cuota: string, occurred_on: string, credito_restante_uf: number | null): Key => ({ cuota, occurred_on, credito_restante_uf });

describe("deptoLedgerChronoCompare", () => {
  it("orders by date first, whatever the balances", () => {
    expect(deptoLedgerChronoCompare(k("9", "2024-01-01", 10), k("8", "2024-01-02", 99))).toBeLessThan(0);
    expect(deptoLedgerChronoCompare(k("8", "2024-01-02", 99), k("9", "2024-01-01", 10))).toBeGreaterThan(0);
  });

  it("orders a same-day pair by decreasing balance: the larger balance is the earlier payment", () => {
    expect(deptoLedgerChronoCompare(k("prepago 1", "2024-11-18", 100), k("10", "2024-11-18", 90))).toBeLessThan(0);
    expect(deptoLedgerChronoCompare(k("10", "2024-11-18", 90), k("prepago 1", "2024-11-18", 100))).toBeGreaterThan(0);
  });

  it("falls back to the cuota label when a balance is missing or the balances are equal", () => {
    expect(deptoLedgerChronoCompare(k("1", "2024-01-01", null), k("2", "2024-01-01", 50))).toBeLessThan(0);
    expect(deptoLedgerChronoCompare(k("2", "2024-01-01", 50), k("1", "2024-01-01", null))).toBeGreaterThan(0);
    expect(deptoLedgerChronoCompare(k("2", "2024-01-01", null), k("1", "2024-01-01", null))).toBeGreaterThan(0);
    expect(deptoLedgerChronoCompare(k("1", "2024-01-01", 50), k("2", "2024-01-01", 50))).toBeLessThan(0);
    expect(deptoLedgerChronoCompare(k("1", "2024-01-01", 50), k("1", "2024-01-01", 50))).toBe(0);
  });
});

describe("assertDeptoPrepagoSequencing", () => {
  it("accepts a prepago equal to the previous balance, a tolerance above it, and a first-row prepago", () => {
    expect(() => assertDeptoPrepagoSequencing([k("9", "2024-11-11", 100), k("prepago 1", "2024-11-18", 100)])).not.toThrow();
    expect(() => assertDeptoPrepagoSequencing([k("9", "2024-11-11", 100), k("prepago 1", "2024-11-18", 100 + 1e-7)])).not.toThrow();
    expect(() => assertDeptoPrepagoSequencing([k("9", "2024-11-11", 100), k("prepago 1", "2024-11-18", 100 + 1e-6)])).not.toThrow();
    expect(() => assertDeptoPrepagoSequencing([k("prepago 1", "2024-11-18", 3000)])).not.toThrow();
  });

  it("lets a regular cuota raise the balance (grace-period capitalization)", () => {
    expect(() => assertDeptoPrepagoSequencing([k("pie", "2024-04-04", 100), k("1", "2024-05-11", 150)])).not.toThrow();
  });

  it("throws on a prepago above the previous balance, naming both rows", () => {
    expect(() => assertDeptoPrepagoSequencing([k("9", "2024-11-11", 100), k("prepago 1", "2024-11-18", 100.01)])).toThrow(
      /prepago "prepago 1" \(2024-11-18\) has credito_restante_uf 100\.01 > previous row "9" 100 — non-sequential balance/
    );
  });

  it("skips rows without a finite balance but keeps comparing against the last finite one", () => {
    expect(() =>
      assertDeptoPrepagoSequencing([k("8", "2024-10-11", 100), k("x", "2024-10-20", null), k("prepago 1", "2024-11-18", 150)])
    ).toThrow(/non-sequential balance/);
    expect(() =>
      assertDeptoPrepagoSequencing([k("8", "2024-10-11", 100), k("x", "2024-10-20", Number.NaN), k("prepago 1", "2024-11-18", 150)])
    ).toThrow(/non-sequential balance/);
    expect(() =>
      assertDeptoPrepagoSequencing([k("8", "2024-10-11", 100), k("x", "2024-10-20", Number.POSITIVE_INFINITY), k("prepago 1", "2024-11-18", 90)])
    ).not.toThrow();
  });
});
