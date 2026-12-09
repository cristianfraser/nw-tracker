import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { decodesOrThrowsOwnError, mutated } from "../test/jsonMutation.js";
import { parseDhlSupplyChainClAnswer } from "./dhlSupplyChainCl.js";

// Allowed errors: a plain `Error` naming «dhl_supply_chain_cl <ref>: …». The answer is the
// carrier's public JSON, so it is fed values of any shape.
//
// An instant that leaves the Date range (or year 9999) once its offset is applied, and an offset
// that is no real «±HH:MM», throw the reader's own error.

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

  it("refuses an offset that is no real ±HH:MM and an instant out of range", () => {
    const withOffset = (tz: string, eta = "2096-12-03T03:00:00.000Z") => ({
      orders: [{ ...IN_TRANSIT.orders[0], estimated_time_of_arrival: eta, estimated_time_of_arrival_tz: tz }],
    });
    expect(() => parseDhlSupplyChainClAnswer("SYNTH", withOffset("+99:99"))).toThrow(/offset/);
    expect(() => parseDhlSupplyChainClAnswer("SYNTH", withOffset("+05:00", "+275760-09-13T00:00:00.000Z"))).toThrow(/out of range/);
    expect(() => parseDhlSupplyChainClAnswer("SYNTH", withOffset("-03:00", "-000001-01-01T00:00:00.000Z"))).toThrow(/out of range/);
  });

  it("answers a Chile-style day or throws its own error for any instant and offset", () => {
    const offset = fc.oneof(fc.constantFrom("-03:00", "+05:30", "+99:99", "-24:00", "+00:60", ""), fc.string({ maxLength: 8 }));
    const instant = fc.oneof(
      fc.integer({ min: -8.64e15, max: 8.64e15 }).map((ms) => new Date(ms).toISOString()),
      fc.constantFrom("2096-12-03T03:00:00.000Z", "12", "")
    );
    fc.assert(
      fc.property(instant, offset, (eta, tz) =>
        decodesOrThrowsOwnError(
          () => parseDhlSupplyChainClAnswer("SYNTH", { orders: [{ ...IN_TRANSIT.orders[0], estimated_time_of_arrival: eta, estimated_time_of_arrival_tz: tz }] }),
          (read) => expect(read.eta?.from).toMatch(/^\d{4}-\d{2}-\d{2}$/)
        )
      )
    );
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
