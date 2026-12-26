import { describe, expect, it } from "vitest";
import {
  assertDeptoPrepagoSequencing,
  deptoCreditoRestanteUfBySnapshotDates,
  deptoLedgerChronoCompare,
  deptoNetEquityUfBySnapshotDates,
  type DeptoMortgageSheetRow,
} from "./deptoDividendosLedger.js";

/** Minimal ledger row: only the fields the fills and the sequencing assert read. */
function row(
  cuota: string,
  occurred_on: string,
  credito_restante_uf: number | null,
  valor_vivienda_uf: number | null = 6000
): DeptoMortgageSheetRow {
  return {
    cuota,
    occurred_on,
    credito_restante_uf,
    valor_vivienda_uf,
  } as unknown as DeptoMortgageSheetRow;
}

/** Repaired Nov-2034 shape: sequential balances, prepago mid-month between cuotas. */
function sequentialLedger(): DeptoMortgageSheetRow[] {
  return [
    row("pie", "2034-04-04", 2800),
    row("8", "2034-10-11", 2600.5),
    row("9", "2034-11-11", 2550.25),
    row("prepago 1", "2034-11-18", 2150.125),
    row("10", "2034-12-11", 2140.0625),
  ];
}

describe("deptoCreditoRestanteUfBySnapshotDates — daily-exact fill", () => {
  it("applies a prepago's balance drop on the prepago's own date", () => {
    const m = deptoCreditoRestanteUfBySnapshotDates(
      ["2034-11-11", "2034-11-17", "2034-11-18", "2034-11-19"],
      sequentialLedger()
    );
    expect(m.get("2034-11-11")).toBe(2550.25);
    expect(m.get("2034-11-17")).toBe(2550.25);
    expect(m.get("2034-11-18")).toBe(2150.125);
    expect(m.get("2034-11-19")).toBe(2150.125);
  });

  it("treats the 1st of a month as a real calendar day (no month-end cutoff expansion)", () => {
    const m = deptoCreditoRestanteUfBySnapshotDates(
      ["2034-11-01", "2034-11-02"],
      sequentialLedger()
    );
    // Neither the Nov-11 cuota nor the Nov-18 prepago may leak into Nov-1.
    expect(m.get("2034-11-01")).toBe(2600.5);
    expect(m.get("2034-11-02")).toBe(2600.5);
  });

  it("orders same-day prepago+cuota pairs by decreasing balance (later payment wins)", () => {
    // Feb-2035 shape: prepago 2 and cuota 12 share 2035-02-11; the cuota-label sort used
    // to apply "12" before "prepago 2" and end the day at the prepago's earlier balance.
    const ledger = [
      row("11", "2035-02-10", 2100.5),
      row("prepago 2", "2035-02-11", 1800.25),
      row("12", "2035-02-11", 1790.125),
    ];
    const m = deptoCreditoRestanteUfBySnapshotDates(["2035-02-11", "2035-02-12"], ledger);
    expect(m.get("2035-02-11")).toBe(1790.125);
    expect(m.get("2035-02-12")).toBe(1790.125);
    const sorted = [...ledger].sort(deptoLedgerChronoCompare).map((r) => r.cuota);
    expect(sorted).toEqual(["11", "prepago 2", "12"]);
  });
});

describe("deptoNetEquityUfBySnapshotDates — prepago equity on its date", () => {
  it("equity steps up on the prepago date, not on the preceding cuota", () => {
    const m = deptoNetEquityUfBySnapshotDates(
      ["2034-11-11", "2034-11-17", "2034-11-18"],
      sequentialLedger()
    );
    expect(m.get("2034-11-11")).toBeCloseTo(6000 - 2550.25, 4);
    expect(m.get("2034-11-17")).toBeCloseTo(6000 - 2550.25, 4);
    expect(m.get("2034-11-18")).toBeCloseTo(6000 - 2150.125, 4);
  });
});

describe("assertDeptoPrepagoSequencing", () => {
  it("accepts sequential ledgers, incl. grace-period capitalization before the first cuota", () => {
    expect(() => assertDeptoPrepagoSequencing(sequentialLedger())).not.toThrow();
    // Balance rising pie -> first billed cuota is real (capitalized grace interest).
    expect(() =>
      assertDeptoPrepagoSequencing([row("pie", "2034-04-04", 2800), row("4", "2034-06-14", 2812.5)])
    ).not.toThrow();
  });

  it("throws on the pre-repair Nov-2034 shape (prepago balance above its predecessor)", () => {
    const broken = [
      row("8", "2034-10-11", 2600.5),
      row("9", "2034-11-11", 2150.125),
      row("prepago 1", "2034-11-18", 2190.375),
    ];
    expect(() => assertDeptoPrepagoSequencing([...broken].sort(deptoLedgerChronoCompare))).toThrow(
      /prepago "prepago 1"/
    );
  });
});
