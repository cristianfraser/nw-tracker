import { describe, expect, it } from "vitest";
import { readAmazonArriving } from "./arriving.js";
import { readAmazonTrackPage } from "./trackPage.js";

/** A synthetic page in the track page's shape: the embedded page-state, and the card's heading. No real id, person or key. */
function page(o: { tracking?: string | null; carrier?: string | null; promise?: string | null; status?: string; order?: string } = {}): string {
  const state = {
    orderId: o.order ?? "999-0000001-0000001",
    shipmentId: "VitestShip1",
    packageIndex: "0",
    shortStatus: o.status ?? "IN_TRANSIT",
    promise: o.promise === null ? {} : { promiseMessage: o.promise ?? "Arriving January 8" },
    ...(o.tracking === null ? { trackingId: "" } : { trackingId: o.tracking ?? "9990000000001" }),
  };
  const json = JSON.stringify(state).replace(/"/g, "&quot;");
  const heading = o.carrier === null ? "" : `<h3 class="a-spacing-small">Shipped with ${o.carrier ?? "Acme Courier"}</h3>`;
  return `<html><script type="a-state" data-a-state="{&quot;key&quot;:&quot;page-state&quot;}">${JSON.stringify(state)}</script><section class="pt-card delivery-card">${heading}</section><i>${json}</i></html>`;
}

describe("Amazon's track page", () => {
  it("reads the order, status, tracking id, carrier and the arrival day", () => {
    expect(readAmazonTrackPage(page(), "2096-12-30")).toEqual({
      order_ref: "999-0000001-0000001",
      shipment_id: "VitestShip1",
      status: "IN_TRANSIT",
      tracking_ref: "9990000000001",
      carrier_printed: "Acme Courier",
      arriving: { from: "2097-01-08", to: "2097-01-08", precision: "day" },
      promise_text: "Arriving January 8",
    });
  });

  it("no tracking id yet is no number and no carrier, the promise still read", () => {
    const p = readAmazonTrackPage(page({ tracking: null, carrier: null }), "2096-12-30");
    expect(p).toMatchObject({ tracking_ref: null, carrier_printed: null, arriving: { from: "2097-01-08" } });
  });

  it("a promise it cannot read gives no date and keeps the number", () => {
    expect(readAmazonTrackPage(page({ promise: "Arriving tomorrow" }), "2096-12-30")).toMatchObject({ tracking_ref: "9990000000001", arriving: null, promise_text: "Arriving tomorrow" });
    expect(readAmazonTrackPage(page({ promise: null }), "2096-12-30")).toMatchObject({ arriving: null, promise_text: null });
  });

  it("throws on a page without its state, with another shape, or a number no one can place", () => {
    expect(() => readAmazonTrackPage("<html>Sign in</html>", "2096-12-30")).toThrow("no page-state");
    expect(() => readAmazonTrackPage(page({ order: "not-an-order" }), "2096-12-30")).toThrow("another shape");
    expect(() => readAmazonTrackPage(page({ carrier: null }), "2096-12-30")).toThrow("Shipped with");
    expect(() => readAmazonTrackPage(page({ tracking: "no good!" }), "2096-12-30")).toThrow("not one the app stores");
  });
});

describe("Amazon's arrival promise", () => {
  it("reads a day, a range in one month and a range across months; anything else is null", () => {
    expect(readAmazonArriving("Arriving January 8", "2096-12-30")).toEqual({ from: "2097-01-08", to: "2097-01-08", precision: "day" });
    expect(readAmazonArriving("Arriving June 10 - 12", "2096-06-03")).toMatchObject({ from: "2096-06-10", to: "2096-06-12", precision: "range" });
    expect(readAmazonArriving("Arriving December 30 - January 2", "2096-12-28")).toMatchObject({ from: "2096-12-30", to: "2097-01-02" });
    expect(readAmazonArriving("Arriving tomorrow", "2096-12-30")).toBeNull();
    expect(readAmazonArriving("Arriving Someday 8", "2096-12-30")).toBeNull();
  });
});
