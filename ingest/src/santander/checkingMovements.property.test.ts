import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { bankAccountMovementsKind } from "nw-tracker-contracts";
import { decodesOrThrowsOwnError, mutated, satisfiesContract } from "../test/jsonMutation.js";
import { isUltimosMovimientosWorkbook, readUltimosMovimientosHeader, ultimosMovimientosPayload } from "./checkingMovements.js";

// Allowed errors: a plain `Error` («Not a Santander …», «… names no account number …»). The rows
// come from `XLSX.utils.sheet_to_json(header: 1, defval: "")`: a list of rows, each a list of
// scalar cells (text, numbers, booleans; an empty cell is ""), so the generator keeps that shape
// and corrupts the cells, the number of rows and the number of cells per row.

const VALID_ROWS = [
  ["Cuenta Corriente: 0-099-00-11223-3"],
  ["Fecha", "Detalle", "Monto cargo ($)", "Monto abono ($)", "Saldo ($)"],
  ["29-09-2026", "Compra comercio sintetico", "1.000", "", "9.000"],
  ["30-09-2026", "123456 Transferencia desde X", "", "2.500", "11.500"],
  ["", "", "", "", ""],
];

const isScalar = (v: unknown): boolean => typeof v === "string" || typeof v === "number" || typeof v === "boolean";
const isSheet = (doc: unknown): doc is unknown[][] => Array.isArray(doc) && doc.every((row) => Array.isArray(row) && row.every(isScalar));

const sheets = fc.oneof(
  mutated(VALID_ROWS).filter(isSheet),
  fc.array(fc.array(fc.oneof(fc.string(), fc.integer(), fc.boolean(), fc.constantFrom("Fecha", "Detalle", "Monto cargo ($)", "Monto abono ($)", "Cuenta Corriente: 12", "29-09-2026")), { maxLength: 6 }), { maxLength: 8 })
);

describe("Santander «ultimos movimientos» rows", () => {
  it("decode the valid synthetic rows (the properties' starting point)", () => {
    expect(ultimosMovimientosPayload(VALID_ROWS).movements).toHaveLength(2);
  });

  it("ultimosMovimientosPayload decodes into a contract-valid payload or throws its own error", () => {
    fc.assert(
      fc.property(sheets, (rows) =>
        decodesOrThrowsOwnError(() => ultimosMovimientosPayload(rows), satisfiesContract(bankAccountMovementsKind.payload))
      )
    );
  });

  it("the header and shape readers answer or throw their own error", () => {
    fc.assert(
      fc.property(sheets, (rows) => {
        expect(typeof isUltimosMovimientosWorkbook(rows)).toBe("boolean");
        decodesOrThrowsOwnError(() => readUltimosMovimientosHeader(rows), (h) => expect(h.accountNumber).toMatch(/^\d+$/));
      })
    );
  });
});
