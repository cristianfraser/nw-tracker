import { describe, expect, it } from "vitest";
import { deliveryShipmentId } from "./deliveryShipment";

describe("deliveryShipmentId", () => {
  it("reads the shipment a delivery event names, and nothing for another kind", () => {
    expect(deliveryShipmentId({ kind: "delivery", key: "delivery|12", source: { type: "shipment", ref: "12" } })).toBe(12);
    expect(deliveryShipmentId({ kind: "card_close", key: "close|1", source: { type: "card_facturacion", ref: "1" } })).toBeNull();
  });

  it("throws on a delivery that names no shipment", () => {
    expect(() => deliveryShipmentId({ kind: "delivery", key: "delivery|x", source: { type: "upcoming_payment", ref: "12" } })).toThrow(/names no shipment/);
    expect(() => deliveryShipmentId({ kind: "delivery", key: "delivery|x", source: { type: "shipment", ref: "abc" } })).toThrow(/names shipment/);
  });
});
