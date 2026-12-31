import { describe, expect, it } from "vitest";
import { purchaseShipmentsKind } from "nw-tracker-contracts";
import { chileWallClock, lookupAnswer } from "./lookup.js";
import type { AmazonTrackPage } from "./trackPage.js";

const listed = { shipment_id: 7, shipment_ref: "1", order_ref: "999-0000001-0000001" };
const page = (o: Partial<AmazonTrackPage> = {}): AmazonTrackPage => ({
  order_ref: "999-0000001-0000001",
  shipment_id: "VitestShip1",
  status: "IN_TRANSIT",
  tracking_ref: "9990000000001",
  carrier_printed: "Acme Courier",
  arriving: { from: "2097-01-08", to: "2097-01-08", precision: "day" },
  promise_text: "Arriving January 8",
  ...o,
});

describe("what Amazon's page answers about a listed shipment", () => {
  it("is the number and the printed carrier, naming the shipment by its ref, and no date", () => {
    const answer = purchaseShipmentsKind.payload.parse(lookupAnswer(listed, page(), "2096-12-30 18:30"));
    expect(answer).toMatchObject({ store: "amazon", source: "store_mail", order_ref: "999-0000001-0000001", order_key: "99900000010000001", ordered_on: null, status: null });
    expect(answer.shipments).toEqual([{ shipment_ref: "1", label: null, date: null, carrier: null, carrier_printed: "Acme Courier", tracking_ref: "9990000000001" }]);
  });

  it("is nothing while the page has no number, and throws for another order's page", () => {
    expect(lookupAnswer(listed, page({ tracking_ref: null, carrier_printed: null }), "2096-12-30 18:30")).toBeNull();
    expect(() => lookupAnswer(listed, page({ order_ref: "999-0000002-0000002" }), "2096-12-30 18:30")).toThrow("not the listed");
  });
});

describe("the Chile wall clock", () => {
  it("states an instant in Santiago's time, summer and winter", () => {
    expect(chileWallClock(new Date("2096-12-30T21:20:45Z"))).toBe("2096-12-30 18:20");
    expect(chileWallClock(new Date("2096-07-01T12:05:00Z"))).toBe("2096-07-01 08:05");
  });
});
