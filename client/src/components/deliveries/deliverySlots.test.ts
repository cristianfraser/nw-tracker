import { afterEach, describe, expect, it } from "vitest";
import i18n from "../../i18n";
import { deliveryUpdatedAgo, deliveryValueSlot } from "./deliverySlots";

type Detail = Parameters<typeof deliveryValueSlot>[0];
const detail = (o: Partial<Detail>): Detail => ({
  kind: "delivery",
  label: "box",
  previous_date: null,
  status: "expected",
  dated: true,
  stage: null,
  last_event: null,
  stale: false,
  tracking: null,
  ...o,
});
const miami = { at: "2096-12-10T14:00:00.000Z", place: "Miami" };

describe("a delivery row's value slot", () => {
  it("is the carrier's latest city while the goods move normally", () => {
    expect(deliveryValueSlot(detail({ status: "in_transit", stage: "in_transit", last_event: miami }))).toEqual({ place: "Miami" });
    expect(deliveryValueSlot(detail({ status: "in_transit", stage: null, last_event: miami }))).toEqual({ place: "Miami" });
    expect(deliveryValueSlot(detail({ status: "in_transit", stage: "in_transit", last_event: { ...miami, place: null } }))).toEqual({ word: "sent" });
  });

  it("names a stage beyond moving, past-date doubt and the delivered day before any city", () => {
    expect(deliveryValueSlot(detail({ status: "in_transit", stage: "out_for_delivery", last_event: miami }))).toEqual({ word: "outForDelivery" });
    expect(deliveryValueSlot(detail({ stage: "available_for_pickup" }))).toEqual({ word: "pickup" });
    expect(deliveryValueSlot(detail({ stage: "delivery_failed" }))).toEqual({ word: "failedAttempt" });
    expect(deliveryValueSlot(detail({ stage: "held" }))).toEqual({ word: "held" });
    expect(deliveryValueSlot(detail({ stage: "label_created" }))).toEqual({ word: "labelCreated" });
    expect(deliveryValueSlot(detail({ status: "unconfirmed", stage: "in_transit", last_event: miami }))).toEqual({ word: "arrived" });
    expect(deliveryValueSlot(detail({ status: "delivered", stage: "delivered" }))).toEqual({ word: "delivered" });
  });

  it("reads «ordered» while no carrier said anything", () => {
    expect(deliveryValueSlot(detail({}))).toEqual({ word: "ordered" });
  });
});

describe("a delivery's last update", () => {
  afterEach(async () => {
    await i18n.changeLanguage("es");
  });

  it("ages in minutes, hours, then days", async () => {
    await i18n.changeLanguage("en");
    const at = "2096-12-10T12:00:00.000Z";
    const after = (ms: number) => deliveryUpdatedAgo(i18n.t, at, new Date(Date.parse(at) + ms));
    expect(after(20_000)).toBe("upd. just now");
    expect(after(45 * 60_000)).toBe("upd. 45 min ago");
    expect(after(3 * 3600_000 + 59 * 60_000)).toBe("upd. 3 h ago");
    expect(after(4 * 86400_000 + 3600_000)).toBe("upd. 4 d ago");
  });
});
