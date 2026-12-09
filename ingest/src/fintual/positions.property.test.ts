import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { decodesOrThrowsOwnError, mutated } from "../test/jsonMutation.js";
import { decodeFintualPositions } from "./positions.js";

// Allowed errors: a plain `Error` naming «Fintual position …» or «Fintual /gql: …».

const VALID = {
  stocksPositionsV2: {
    positions: [
      { id: "p1", shares: 2.5, asset: { id: "a1", symbol: "tsta", name: "Test Stock A" } },
      { id: "p2", shares: 0.000000012, asset: { id: "a2", symbol: "TSTB", name: "Test Stock B" } },
    ],
  },
};

describe("decodeFintualPositions", () => {
  it("decodes the valid synthetic answer (the property's starting point)", () => {
    expect(decodeFintualPositions(VALID).map((p) => p.symbol)).toEqual(["TSTA", "TSTB"]);
  });

  it("refuses a share count that cannot be written as a plain decimal", () => {
    const tooBig = { stocksPositionsV2: { positions: [{ shares: 1e21, asset: { symbol: "TSTA", name: "Test Stock A" } }] } };
    expect(() => decodeFintualPositions(tooBig)).toThrow(/plain decimal/);
  });

  it("decodes or throws its own error for any JSON, and for a valid answer with corruptions", () => {
    fc.assert(
      fc.property(fc.oneof(fc.jsonValue(), mutated(VALID)), (data) =>
        decodesOrThrowsOwnError(
          () => decodeFintualPositions(data),
          (positions) => {
            for (const p of positions) {
              expect(p.symbol).toBe(p.symbol.trim().toUpperCase());
              expect(p.symbol).not.toBe("");
              expect(p.name).not.toBe("");
              // A count that cannot be written as a plain decimal (1e21 and up) throws instead.
              expect(p.shares).toMatch(/^\d+(\.\d+)?$/);
            }
          }
        )
      )
    );
  });
});
