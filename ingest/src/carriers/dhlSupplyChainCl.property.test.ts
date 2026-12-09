import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { decodesOrThrowsOwnError, mutated } from "../test/jsonMutation.js";
import { parseDhlSupplyChainClAnswer } from "./dhlSupplyChainCl.js";

// Allowed errors: a plain `Error` naming «dhl_supply_chain_cl <ref>: …». The answer is the
// carrier's public JSON, so it is fed values of any shape.
//
// Known gaps (findings, production code untouched; fc.jsonValue() never reaches them, so the
// property below holds, but a hand probe shows them):
//  - An instant at the edge of the Date range plus its offset (`estimated_time_of_arrival:
//    "+275760-09-13T00:00:00.000Z"`, tz «+05:00») dies with `RangeError: Invalid time value` in
//    localDay (`toISOString` of an out-of-range date), not with the decoder's own error.
//  - The offset is only matched as «±HH:MM», so «+99:99» is accepted and moves the day by 100 hours.

const IN_TRANSIT = {
  orders: [
    {
      order_id: "SYNTH-ORDER-0001",
      status_code: "IN_TRANSIT",
      order_status_date: "2096-11-30T18:20:48.000Z",
      order_status_date_tz: "-03:00",
      estimated_time_of_arrival: "2096-12-03T03:00:00.000Z",
      estimated_time_of_arrival_tz: "-03:00",
      status_object: [{ status_name: "Created", dynamic_items: { line1: { code: "ORIG_CODE", numberValue: null } } }],
    },
  ],
};
const DELIVERED = { orders: [{ ...IN_TRANSIT.orders[0], status_code: "DELIVERED" }] };

describe("parseDhlSupplyChainClAnswer", () => {
  it("decodes the valid synthetic answers (the property's starting point)", () => {
    expect(parseDhlSupplyChainClAnswer("SYNTH", IN_TRANSIT).status).toBe("in_transit");
    expect(parseDhlSupplyChainClAnswer("SYNTH", DELIVERED).delivered_on).toBe("2096-11-30");
  });

  it("decodes or throws its own error for any JSON, and for a valid answer with corruptions", () => {
    fc.assert(
      fc.property(fc.oneof(fc.jsonValue(), mutated(IN_TRANSIT), mutated(DELIVERED)), (body) =>
        decodesOrThrowsOwnError(
          () => parseDhlSupplyChainClAnswer("SYNTH", body),
          (read) => {
            expect(["expected", "in_transit", "delivered", "unknown"]).toContain(read.status);
            if (read.status === "delivered") expect(read.delivered_on).toMatch(/^\d{4}-\d{2}-\d{2}$/);
            if (read.eta) expect(read.eta.from).toMatch(/^\d{4}-\d{2}-\d{2}$/);
          }
        )
      )
    );
  });
});
