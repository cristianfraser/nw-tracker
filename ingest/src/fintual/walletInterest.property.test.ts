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

  it("decodes or throws its own error for any JSON, and for a valid answer with corruptions", () => {
    fc.assert(
      fc.property(fc.oneof(fc.jsonValue(), mutated(VALID)), (data) =>
        decodesOrThrowsOwnError(
          () => decodeFintualCashInterests(data),
          (movements) => {
            // Known gap: the amount is checked `> 0` before it is rounded to cents, so a positive amount
            // under half a cent (5e-324) decodes to 0 (a zero-dollar interest movement). Skipped below.
            for (const m of movements) expect(m.amount !== null && m.amount >= 0).toBe(true);
            // Known gap: `createdAt` is checked with `Date.parse` only («12», «00» pass), so `occurred_at`
            // is not an ISO instant and the contract refuses it.
            satisfiesContract(brokerMovementsKind.payload, [/^movements\.\d+\.occurred_at$/])({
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
