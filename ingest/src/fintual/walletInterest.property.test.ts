import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { brokerMovementsKind } from "nw-tracker-contracts";
import { decodesOrThrowsOwnError, mutated, satisfiesContract } from "../test/jsonMutation.js";
import { decodeFintualCashInterests } from "./walletInterest.js";

// Allowed errors: a plain `Error` naming «Fintual cash interest …» or «Fintual /gql: …».

const VALID = {
  stocksWalletCashInterests: [
    { id: "i1", date: "2026-09-30", createdAt: "2026-09-30T12:00:00.000Z", amount: 0.1234 },
    { id: "i2", date: "2026-10-30", createdAt: "2026-10-30T12:00:00.000Z", amount: 12 },
  ],
};

describe("decodeFintualCashInterests", () => {
  it("decodes the valid synthetic answer (the property's starting point)", () => {
    expect(decodeFintualCashInterests(VALID)).toHaveLength(2);
  });

  it("refuses a credit that rounds to zero cents and a createdAt that is no ISO instant", () => {
    const row = { id: "i1", date: "2026-09-30", createdAt: "2026-09-30T12:00:00.000Z", amount: 0.1 };
    expect(() => decodeFintualCashInterests({ stocksWalletCashInterests: [{ ...row, amount: 0.004 }] })).toThrow(/cents/);
    expect(() => decodeFintualCashInterests({ stocksWalletCashInterests: [{ ...row, createdAt: "12" }] })).toThrow(/ISO instant/);
  });

  it("sends an instant the contract takes when Fintual prints it without seconds", () => {
    const row = { id: "i1", date: "2026-09-30", createdAt: "2026-09-30T12:00-03:00", amount: 0.1 };
    const movements = decodeFintualCashInterests({ stocksWalletCashInterests: [row] });
    expect(movements[0]?.occurred_at).toBe("2026-09-30T12:00:00-03:00");
    expect(brokerMovementsKind.payload.safeParse({ broker: "fintual", read_at: "2026-12-01T00:00:00.000Z", movements }).success).toBe(true);
  });

  it("decodes or throws its own error for any JSON, and for a valid answer with corruptions", () => {
    fc.assert(
      fc.property(fc.oneof(fc.jsonValue(), mutated(VALID)), (data) =>
        decodesOrThrowsOwnError(
          () => decodeFintualCashInterests(data),
          (movements) => {
            // A credit is positive after its rounding to cents, and its instant is a full ISO instant.
            for (const m of movements) expect(m.amount !== null && m.amount > 0).toBe(true);
            satisfiesContract(brokerMovementsKind.payload)({
              broker: "fintual",
              read_at: "2026-12-01T00:00:00.000Z",
              movements,
            });
          }
        )
      )
    );
  });
});
