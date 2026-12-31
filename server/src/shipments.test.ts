import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import express from "express";
import { CARRIER_SLUGS, INGEST_TASKS_API_PATH, PURCHASE_STORES, SHIPMENTS_TO_TRACK_TASK, addDaysIso, readCaseFile, readDeliveryDate, type PurchaseShipmentsPayload, type ReadDeliveryDate, type StatedDeliveryDate } from "nw-tracker-contracts";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { UpcomingPaymentsDto } from "nw-tracker-contracts/dto";
import { buildCalendarPayloadFor } from "./calendar/calendarPayload.js";
import { deliveryEvents } from "./calendar/calendarEvents.js";
import { withUpcomingIncoming } from "./calendar/upcomingIncoming.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { db } from "./db.js";
import { receiveIngest } from "./ingestHandlers.js";
import { registerIngestRoutes } from "./routes/ingest.js";
import { registerShipmentRoutes } from "./routes/shipments.js";
import {
  applyPurchaseShipments,
  listOpenShipments,
  markShipmentDeliveredByHand,
  shipmentLabelKey,
  setShipmentDateByHand,
  shipmentCarrierConditionKey,
  shipmentsToLookUp,
  shipmentsToTrack,
  SHIPMENT_CARRIER_TITLE,
  TRACKING_WINDOW_DAYS,
} from "./shipments.js";

/**
 * Deliveries (`shipments.ts`, docs/deliveries-plan.md): orders and shipments from store and
 * courier mails, carrier reads, the by-hand routes, the calendar's `delivery` events. Synthetic
 * stores' orders (order keys «VT…»), mails and tracking numbers only; far-future days so no real
 * shipment shares the calendar window (the payload test sits in 2027, inside the holiday table).
 */
const PREFIX = "<vitest-ship-";
let seq = 0;
const mid = (tag: string) => `${PREFIX}${tag}-${++seq}@test>`;
let keySeq = 0;
const orderKey = () => `VT${Date.now() % 100000}${++keySeq}`;

function send(payload: PurchaseShipmentsPayload, ref = mid("mail")) {
  return receiveIngest("purchase.shipments", payload, { source: { channel: "email", ref } });
}

function storeMail(key: string, o: Partial<PurchaseShipmentsPayload> = {}): PurchaseShipmentsPayload {
  return {
    store: "micoca_cola",
    source: "store_mail",
    order_ref: `${key.slice(0, -2)}-${key.slice(-2)}`,
    order_key: key,
    ordered_on: "2096-03-02",
    sent_at_chile: "2096-03-02 10:00",
    shipments: [{ shipment_ref: "1", label: "Vitest crate · 2 items", date: { from: "2096-03-04", to: "2096-03-04", precision: "day" }, carrier: null, carrier_printed: null, tracking_ref: null }],
    status: null,
    ...o,
  };
}

function courierMail(key: string, o: Partial<PurchaseShipmentsPayload>): PurchaseShipmentsPayload {
  return {
    store: "micoca_cola",
    source: "courier_mail",
    order_ref: null,
    order_key: key,
    ordered_on: null,
    sent_at_chile: "2096-03-04 09:12",
    shipments: [{ shipment_ref: "1", label: null, date: null, carrier: null, carrier_printed: null, tracking_ref: null }],
    status: null,
    ...o,
  };
}

const shipmentIdOf = (key: string, ref = "1") =>
  (
    db
      .prepare(`SELECT s.id FROM shipments s JOIN purchase_orders o ON o.id = s.order_id WHERE o.order_key = ? AND s.shipment_ref = ?`)
      .get(key, ref) as { id: number }
  ).id;
/** The calendar's key of a shipment. */
const eventKey = (id: number): string =>
  db.prepare(`SELECT 'delivery|' || o.store || '|' || o.order_key || '|' || s.shipment_ref FROM shipments s JOIN purchase_orders o ON o.id = s.order_id WHERE s.id = ?`).pluck().get(id) as string;
const stateOf = (id: number) => (db.prepare(`SELECT state, delivered_on, closed_by FROM shipments WHERE id = ?`).get(id) as { state: string; delivered_on: string | null; closed_by: string | null });
const openCarrierQuestions = (id: number) =>
  (
    db
      .prepare(`SELECT COUNT(*) AS n FROM app_messages WHERE condition_key = ? AND kind = 'notification' AND resolved_at IS NULL AND title = ?`)
      .get(shipmentCarrierConditionKey(id), SHIPMENT_CARRIER_TITLE) as { n: number }
  ).n;

afterAll(() => {
  const ids = (db.prepare(`SELECT s.id FROM shipments s JOIN purchase_orders o ON o.id = s.order_id WHERE o.order_key LIKE 'VT%'`).all() as { id: number }[]).map((r) => r.id);
  for (const id of ids) db.prepare(`DELETE FROM app_messages WHERE condition_key = ?`).run(shipmentCarrierConditionKey(id));
  db.prepare(`DELETE FROM purchase_orders WHERE order_key LIKE 'VT%'`).run();
  db.prepare(`DELETE FROM ingest_documents WHERE source_ref LIKE ?`).run(`${PREFIX}%`);
});

describe("stores and carriers are rows", () => {
  it("holds the contract's stores and carriers to the tables' rows", () => {
    const slugs = (table: string) => (db.prepare(`SELECT slug FROM ${table} ORDER BY slug`).all() as { slug: string }[]).map((r) => r.slug);
    expect(slugs("purchase_stores")).toEqual([...PURCHASE_STORES].sort());
    expect(slugs("shipment_carriers")).toEqual([...CARRIER_SLUGS].sort());
  });
});

describe("delivery dates on the server (data/deliveryDateCases.json)", () => {
  type Case = { name: string; mail_day: string; stated: StatedDeliveryDate; expect?: ReadDeliveryDate; throws?: string };
  for (const c of readCaseFile<Case[]>("deliveryDateCases.json")) {
    it(c.name, () => {
      if (c.throws) expect(() => readDeliveryDate(c.stated, c.mail_day)).toThrow(c.throws);
      else expect(readDeliveryDate(c.stated, c.mail_day)).toEqual(c.expect);
    });
  }
});

describe("purchase.shipments: store and courier mails", () => {
  it("creates the order from the store's mail, waits a courier mail for it, then follows it to delivered", () => {
    const key = orderKey();
    const early = send(courierMail(key, { status: "shipped" }));
    expect(early.status).toBe("applied");
    expect(early.retry).toBe(true);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM purchase_orders WHERE order_key = ?`).get(key)).toEqual({ n: 0 });

    const confirmation = send(storeMail(key));
    expect(confirmation.status).toBe("applied");
    const id = shipmentIdOf(key);
    expect(stateOf(id).state).toBe("expected");
    expect(listOpenShipments("2096-03-03").find((s) => s.id === id)).toMatchObject({
      store_name: "miCoca-Cola",
      label: "Vitest crate · 2 items",
      date_from: "2096-03-04",
      status: "expected",
      previous_date: null,
    });

    // «despachado … hoy»: a day reading for the mail's day, in transit.
    send(courierMail(key, { sent_at_chile: "2096-03-05 08:40", status: "shipped", shipments: [{ shipment_ref: "1", label: null, date: { from: "2096-03-05", to: "2096-03-05", precision: "day" }, carrier: null, carrier_printed: null, tracking_ref: null }] }));
    expect(stateOf(id).state).toBe("in_transit");
    expect(listOpenShipments("2096-03-05").find((s) => s.id === id)).toMatchObject({ date_from: "2096-03-05", previous_date: "2096-03-04", status: "in_transit" });

    // «Ya entregamos»: closed, gone from the calendar; a later «shipped» does not reopen it.
    send(courierMail(key, { sent_at_chile: "2096-03-05 13:50", status: "delivered" }));
    expect(stateOf(id)).toEqual({ state: "delivered", delivered_on: "2096-03-05", closed_by: "mail" });
    send(courierMail(key, { sent_at_chile: "2096-03-05 14:00", status: "shipped" }));
    expect(stateOf(id).state).toBe("delivered");
    expect(listOpenShipments("2096-03-05").some((s) => s.id === id)).toBe(false);
  });

  it("refuses a store mail that restates its order with another day", () => {
    const key = orderKey();
    send(storeMail(key));
    const other = send(storeMail(key, { ordered_on: "2096-03-01" }));
    expect(other.status).toBe("conflict");
  });

  it("takes a store mail that does not print the order's day as the order on file", () => {
    const key = orderKey();
    send(storeMail(key));
    const shipping = send(storeMail(key, { ordered_on: null, sent_at_chile: "2096-03-03 09:00", status: "shipped" }));
    expect(shipping.status).toBe("applied");
    expect(db.prepare(`SELECT ordered_on FROM purchase_orders WHERE order_key = ?`).get(key)).toEqual({ ordered_on: "2096-03-02" });
    expect(stateOf(shipmentIdOf(key)).state).toBe("in_transit");
  });

  it("creates the order from a shipping mail that prints no order day, and takes the day from a later mail", () => {
    const key = orderKey();
    expect(send(storeMail(key, { ordered_on: null, status: "shipped" })).status).toBe("applied");
    expect(db.prepare(`SELECT ordered_on FROM purchase_orders WHERE order_key = ?`).get(key)).toEqual({ ordered_on: null });
    expect(send(storeMail(key, { sent_at_chile: "2096-03-03 10:00" })).status).toBe("applied");
    expect(db.prepare(`SELECT ordered_on FROM purchase_orders WHERE order_key = ?`).get(key)).toEqual({ ordered_on: "2096-03-02" });
    expect(send(storeMail(key, { ordered_on: "2096-03-01", sent_at_chile: "2096-03-04 10:00" })).status).toBe("conflict");
  });

  it("finds a package by its tracking number and never folds another package into it", () => {
    const key = orderKey();
    const mail = (o: { label: string; tracking: string; at: string; status: PurchaseShipmentsPayload["status"] }): PurchaseShipmentsPayload => ({
      store: "apple_store",
      source: "store_mail",
      order_ref: key,
      order_key: key,
      ordered_on: null,
      sent_at_chile: o.at,
      shipments: [{ shipment_ref: null, label: o.label, date: null, carrier: "dhl_supply_chain_cl", carrier_printed: null, tracking_ref: o.tracking }],
      status: o.status,
    });
    send(storeMail(key, { store: "apple_store", order_ref: key, shipments: [{ shipment_ref: "1", label: "Vitest speaker", date: null, carrier: null, carrier_printed: null, tracking_ref: null }] }));
    const id = shipmentIdOf(key);
    expect(send(mail({ label: "Vitest speaker", tracking: "VTPKG00001", at: "2096-03-03 10:00", status: "shipped" })).status).toBe("applied");

    // The same package under other words: found by its number.
    expect(send(mail({ label: "Vitest speaker, grey", tracking: "VTPKG00001", at: "2096-03-05 10:00", status: "delivered" })).status).toBe("applied");
    expect(stateOf(id).state).toBe("delivered");

    // Another number for the order's only shipment is another package: refused, not folded in.
    const other = send(mail({ label: "Vitest speaker", tracking: "VTPKG00002", at: "2096-03-06 10:00", status: "shipped" }));
    expect(other.status).toBe("conflict");
    expect(db.prepare(`SELECT tracking_ref FROM shipments WHERE id = ?`).get(id)).toEqual({ tracking_ref: "VTPKG00001" });
  });

  it("refuses a numbered shipment's mail stating another tracking number", () => {
    const key = orderKey();
    const withNumber = (tracking: string) => [{ shipment_ref: "1", label: "Vitest crate · 2 items", date: null, carrier: null, carrier_printed: "VITEST FREIGHT SA", tracking_ref: tracking }];
    send(storeMail(key, { shipments: withNumber("VTNUM00001") }));
    expect(send(storeMail(key, { sent_at_chile: "2096-03-03 10:00", shipments: withNumber("VTNUM00001") })).status).toBe("applied");
    expect(send(storeMail(key, { sent_at_chile: "2096-03-04 10:00", shipments: withNumber("VTNUM00002") })).status).toBe("conflict");
  });

  it("keeps the fullest label its mails give a shipment, whichever is read first", () => {
    const labels = ["2 items", "Vitest crate and 1 more item"];
    const kept = [labels, [...labels].reverse()].map((inOrder) => {
      const key = orderKey();
      for (const [i, label] of inOrder.entries()) {
        send(storeMail(key, { sent_at_chile: `2096-03-0${i + 1} 10:00`, shipments: [{ shipment_ref: "1", label, date: null, carrier: null, carrier_printed: null, tracking_ref: null }] }));
      }
      return db.prepare(`SELECT s.label FROM shipments s JOIN purchase_orders o ON o.id = s.order_id WHERE o.order_key = ?`).pluck().all(key);
    });
    expect(kept).toEqual([[labels[1]], [labels[1]]]);
  });

  it("reads Apple's split order: a shipment per «Envío», the shipping mail's carrier and number by label", () => {
    const key = orderKey();
    send({
      store: "apple_store",
      source: "store_mail",
      order_ref: key,
      order_key: key,
      ordered_on: "2096-04-01",
      sent_at_chile: "2096-04-01 17:45",
      shipments: [
        { shipment_ref: "1", label: "Vitest speaker", date: { from: "2096-04-04", to: "2096-04-04", precision: "day" }, carrier: null, carrier_printed: null, tracking_ref: null },
        { shipment_ref: "2", label: "Vitest cable", date: { from: "2096-04-08", to: "2096-04-08", precision: "day" }, carrier: null, carrier_printed: null, tracking_ref: null },
      ],
      status: null,
    });
    const shipping = send({
      store: "apple_store",
      source: "store_mail",
      order_ref: key,
      order_key: key,
      ordered_on: "2096-04-01",
      sent_at_chile: "2096-04-02 12:05",
      shipments: [{ shipment_ref: null, label: "Vitest speaker", date: null, carrier: "dhl_supply_chain_cl", carrier_printed: null, tracking_ref: "VTTRACK0001" }],
      status: "shipped",
    });
    expect(shipping.status).toBe("applied");
    const speaker = shipmentIdOf(key, "1");
    const cable = shipmentIdOf(key, "2");
    expect(stateOf(speaker).state).toBe("in_transit");
    expect(stateOf(cable).state).toBe("expected");
    expect(db.prepare(`SELECT carrier, tracking_ref FROM shipments WHERE id = ?`).get(speaker)).toEqual({ carrier: "dhl_supply_chain_cl", tracking_ref: "VTTRACK0001" });
    expect(openCarrierQuestions(speaker)).toBe(0);
  });

  it("matches a shipping mail's items to their shipment on the words, not the exact text", () => {
    expect(shipmentLabelKey("HomePod mini 2 – Color medianoche Cant. 1")).toBe(shipmentLabelKey("Homepod Mini 2 - Color Medianoche"));
    expect(shipmentLabelKey("Cable USB-C x 2")).toBe(shipmentLabelKey("cable usb c"));
    expect(shipmentLabelKey("Vitest speaker")).not.toBe(shipmentLabelKey("Vitest cable"));
  });

  it("asks once which carrier a number with no known carrier belongs to, and resolves it when set", async () => {
    const key = orderKey();
    send(storeMail(key, { store: "apple_store", order_ref: key, shipments: [{ shipment_ref: "1", label: "Vitest lamp", date: { from: "2096-05-04", to: "2096-05-04", precision: "day" }, carrier: null, carrier_printed: "VITEST FREIGHT SA", tracking_ref: "VTUNKNOWN01" }] }));
    const id = shipmentIdOf(key);
    expect(openCarrierQuestions(id)).toBe(1);
    send(storeMail(key, { store: "apple_store", order_ref: key, sent_at_chile: "2096-03-03 10:00", shipments: [{ shipment_ref: "1", label: "Vitest lamp", date: null, carrier: null, carrier_printed: "VITEST FREIGHT SA", tracking_ref: "VTUNKNOWN01" }] }));
    expect(openCarrierQuestions(id)).toBe(1);
    expect((db.prepare(`SELECT COUNT(*) AS n FROM app_messages WHERE condition_key = ?`).get(shipmentCarrierConditionKey(id)) as { n: number }).n).toBe(1);
    const trackingOf = () => listOpenShipments("2096-03-03").find((s) => s.id === id)?.tracking;
    expect(trackingOf()).toEqual({ carrier: null, carrier_printed: "VITEST FREIGHT SA", ref: "VTUNKNOWN01", enabled: true, page: { site: "track17", url: "https://t.17track.net/en#nums=VTUNKNOWN01" }, unread: "track17_off" });
    const { setShipmentTrackingByHand } = await import("./shipments.js");
    setShipmentTrackingByHand(id, { carrier: null, tracking_ref: "VTUNKNOWN01", tracking_enabled: false });
    expect(openCarrierQuestions(id)).toBe(0);
    expect(trackingOf()).toEqual({ carrier: null, carrier_printed: "VITEST FREIGHT SA", ref: "VTUNKNOWN01", enabled: false, page: { site: "track17", url: "https://t.17track.net/en#nums=VTUNKNOWN01" }, unread: null });
    setShipmentTrackingByHand(id, { carrier: "dhl_supply_chain_cl", tracking_ref: "VTKNOWN0002", tracking_enabled: true });
    // `unread` left out: a change by hand is dated by the real clock, decades before this fixture's day.
    expect(trackingOf()).toMatchObject({ carrier: "dhl_supply_chain_cl", carrier_printed: "VITEST FREIGHT SA", ref: "VTKNOWN0002", enabled: true, page: { site: "dhl_supply_chain_cl", url: "https://mysctrackandtrace.dhl.com/cview/search?c=CL&lang=ES&num=VTKNOWN0002" } });
    expect(openCarrierQuestions(id)).toBe(0);
  });
});

describe("shipment.tracking: the carrier readers", () => {
  it("lists what is due by the cadence, records a moved arrival and closes on delivered", () => {
    const key = orderKey();
    send({
      store: "apple_store",
      source: "store_mail",
      order_ref: key,
      order_key: key,
      ordered_on: "2096-06-01",
      sent_at_chile: "2096-06-01 10:00",
      shipments: [{ shipment_ref: "1", label: "Vitest tablet", date: { from: "2096-06-10", to: "2096-06-10", precision: "day" }, carrier: "dhl_supply_chain_cl", carrier_printed: null, tracking_ref: "VTTRACK0002" }],
      status: null,
    });
    const id = shipmentIdOf(key);
    const due = (now: string, today: string) => shipmentsToTrack(new Date(now), today).shipments.some((s) => s.shipment_id === id);
    expect(due("2096-06-02T12:00:00Z", "2096-06-02")).toBe(true);

    type Stage = "label_created" | "in_transit" | "out_for_delivery" | "delivery_failed" | "delivered" | null;
    const read = (
      at: string,
      o: {
        status: "expected" | "in_transit" | "delivered" | "unknown";
        eta: { from: string; to: string } | null;
        delivered_on?: string;
        stage?: Stage;
        last_event?: { at: string; place: string | null } | null;
      }
    ) =>
      receiveIngest(
        "shipment.tracking",
        {
          reads: [
            {
              shipment_id: id,
              carrier: "dhl_supply_chain_cl",
              tracking_ref: "VTTRACK0002",
              read_at: at,
              status: o.status,
              status_code: o.status.toUpperCase(),
              stage: o.stage ?? null,
              last_event: o.last_event ?? null,
              eta: o.eta,
              delivered_on: o.delivered_on ?? null,
            },
          ],
          failures: [],
        },
        { source: { channel: "api", ref: `vitest-track-${at}` } }
      );
    read("2096-06-02T12:00:00Z", { status: "expected", eta: { from: "2096-06-10", to: "2096-06-10" } });
    // Due in eight days: read again a day later, not an hour later.
    expect(due("2096-06-02T13:00:00Z", "2096-06-02")).toBe(false);
    expect(due("2096-06-03T12:00:00Z", "2096-06-03")).toBe(true);
    // The carrier moves it a day earlier: a reading, «was» the store's day.
    read("2096-06-03T12:00:00Z", { status: "in_transit", eta: { from: "2096-06-09", to: "2096-06-09" } });
    expect(listOpenShipments("2096-06-03").find((s) => s.id === id)).toMatchObject({ date_from: "2096-06-09", previous_date: "2096-06-10", status: "in_transit", source: "carrier" });
    // In transit: hourly.
    expect(due("2096-06-03T13:00:00Z", "2096-06-03")).toBe(true);
    // The same estimate again adds nothing.
    read("2096-06-03T13:00:00Z", { status: "in_transit", eta: { from: "2096-06-09", to: "2096-06-09" } });
    expect((db.prepare(`SELECT COUNT(*) AS n FROM shipment_date_readings WHERE shipment_id = ?`).get(id) as { n: number }).n).toBe(2);
    // A date set by hand stands while the carrier keeps its own date…
    // (set between the carrier's reads: a hand date is read «now»)
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2096-06-03T13:30:00Z"));
    setShipmentDateByHand(id, "2096-06-11");
    vi.useRealTimers();
    read("2096-06-03T14:00:00Z", { status: "in_transit", eta: { from: "2096-06-09", to: "2096-06-09" } });
    expect(listOpenShipments("2096-06-03").find((s) => s.id === id)).toMatchObject({ date_from: "2096-06-11", source: "hand" });
    // …and gives way when the carrier states another one.
    read("2096-06-03T15:00:00Z", { status: "in_transit", eta: { from: "2096-06-08", to: "2096-06-08" } });
    expect(listOpenShipments("2096-06-03").find((s) => s.id === id)).toMatchObject({ date_from: "2096-06-08", source: "carrier" });
    // A status code the reader does not map changes no state; its date still counts.
    read("2096-06-03T16:00:00Z", { status: "unknown", eta: { from: "2096-06-07", to: "2096-06-07" } });
    expect(stateOf(id)).toMatchObject({ state: "in_transit" });
    expect(listOpenShipments("2096-06-03").find((s) => s.id === id)).toMatchObject({ date_from: "2096-06-07" });
    // What the carrier says now: its stage and latest event, shown with the shipment.
    read("2096-06-03T17:00:00Z", { status: "in_transit", eta: null, stage: "in_transit", last_event: { at: "2096-06-03T10:30:00-04:00", place: "Miami" } });
    expect(listOpenShipments("2096-06-03").find((s) => s.id === id)).toMatchObject({
      stage: "in_transit",
      last_event: { at: "2096-06-03T14:30:00.000Z", place: "Miami" },
      stale: false,
    });
    // An older event (a lagging answer) does not move it back; a code not mapped keeps the stage.
    read("2096-06-03T18:00:00Z", { status: "unknown", eta: null, stage: null, last_event: { at: "2096-06-02T10:00:00Z", place: "Atlanta" } });
    expect(listOpenShipments("2096-06-03").find((s) => s.id === id)).toMatchObject({
      stage: "in_transit",
      last_event: { at: "2096-06-03T14:30:00.000Z", place: "Miami" },
    });
    // Four Chile days after its latest event, the carrier has gone quiet.
    expect(listOpenShipments("2096-06-06").find((s) => s.id === id)).toMatchObject({ stale: false });
    expect(listOpenShipments("2096-06-07").find((s) => s.id === id)).toMatchObject({ stale: true });
    // Two days past its date with no news: read daily, never dropped (a month and more later too).
    // (the latest date is 06-07: unconfirmed from 06-10, in transit or not)
    expect(due("2096-06-10T15:00:00Z", "2096-06-10")).toBe(true);
    read("2096-06-10T15:00:00Z", { status: "in_transit", eta: null });
    expect(due("2096-06-10T16:30:00Z", "2096-06-10")).toBe(false);
    expect(due("2096-06-11T14:30:00Z", "2096-06-11")).toBe(true);
    expect(due("2096-08-20T17:00:00Z", "2096-08-20")).toBe(true);
    read("2096-08-20T17:00:00Z", { status: "delivered", eta: null, delivered_on: "2096-06-09" });
    expect(stateOf(id)).toEqual({ state: "delivered", delivered_on: "2096-06-09", closed_by: "carrier" });
    expect(due("2096-08-21T17:00:00Z", "2096-08-21")).toBe(false);
  });
});

describe("shipment.tracking: 17TRACK reads a number with no carrier", () => {
  const FLAG = "SHIPMENT_TRACKING_17TRACK_ENABLED";
  let before: string | undefined;
  beforeAll(() => {
    before = process.env[FLAG];
  });
  afterAll(() => {
    if (before === undefined) delete process.env[FLAG];
    else process.env[FLAG] = before;
  });

  function mailedWithNumber(tracking: string): number {
    const key = orderKey();
    send(storeMail(key, { store: "apple_store", order_ref: key, shipments: [{ shipment_ref: "1", label: "Vitest record", date: null, carrier: null, carrier_printed: "VITEST LOGISTICS", tracking_ref: tracking }] }));
    return shipmentIdOf(key);
  }
  // A day inside the tracking window of the fixtures' mails.
  const listed = (id: number) => shipmentsToTrack(new Date("2096-04-02T12:00:00Z"), "2096-04-02").shipments.find((s) => s.shipment_id === id);
  const track17Read = (id: number, tracking: string, o: { failure?: boolean } = {}) =>
    receiveIngest(
      "shipment.tracking",
      o.failure
        ? { reads: [], failures: [{ shipment_id: id, carrier: "track17", error: "17TRACK cannot tell the carrier", carrier_unknown: true }] }
        : {
            reads: [
              {
                shipment_id: id,
                carrier: "track17",
                tracking_ref: tracking,
                read_at: "2096-09-02T12:00:00Z",
                status: "in_transit",
                status_code: "InTransit_Other",
                stage: "in_transit",
                last_event: null,
                eta: { from: "2096-09-09", to: "2096-09-10" },
                delivered_on: null,
              },
            ],
            failures: [],
          },
      { source: { channel: "api", ref: mid("track17") } }
    );

  it("is off unless turned on: the number is asked about and not listed", () => {
    delete process.env[FLAG];
    const id = mailedWithNumber("VTAGGR0001");
    expect(openCarrierQuestions(id)).toBe(1);
    expect(listed(id)).toBeUndefined();
  });

  it("lists the number for track17 while on, asks nothing, and a read answers an open question", () => {
    delete process.env[FLAG];
    const asked = mailedWithNumber("VTAGGR0002");
    expect(openCarrierQuestions(asked)).toBe(1);
    process.env[FLAG] = "1";
    const quiet = mailedWithNumber("VTAGGR0003");
    expect(openCarrierQuestions(quiet)).toBe(0);
    expect(listed(quiet)).toEqual({ shipment_id: quiet, carrier: "track17", tracking_ref: "VTAGGR0003", track17_carrier: null });
    expect(listed(asked)).toMatchObject({ carrier: "track17" });
    track17Read(asked, "VTAGGR0002");
    expect(openCarrierQuestions(asked)).toBe(0);
    expect(db.prepare(`SELECT carrier, state FROM shipments WHERE id = ?`).get(asked)).toEqual({ carrier: null, state: "in_transit" });
    expect(listOpenShipments("2096-09-02").find((s) => s.id === asked)).toMatchObject({ date_from: "2096-09-09", date_to: "2096-09-10", source: "carrier" });
  });

  it("lists the 17TRACK carrier the mail's printed carrier name maps to", () => {
    process.env[FLAG] = "1";
    db.prepare(`INSERT INTO track17_printed_carriers (printed_key, track17_carrier, track17_name) VALUES ('vitest logistics', 999001, 'Vitest Post')`).run();
    try {
      // The mail prints «VITEST LOGISTICS»: case and spacing aside, the mapped name.
      const id = mailedWithNumber("VTAGGR0006");
      expect(listed(id)).toEqual({ shipment_id: id, carrier: "track17", tracking_ref: "VTAGGR0006", track17_carrier: 999001 });
      // Its 17TRACK page names that carrier too.
      expect(listOpenShipments("2096-04-02").find((s) => s.id === id)?.tracking.page).toEqual({
        site: "track17",
        url: "https://t.17track.net/en#nums=VTAGGR0006&fc=999001",
      });
    } finally {
      db.prepare(`DELETE FROM track17_printed_carriers WHERE printed_key = 'vitest logistics'`).run();
    }
  });

  it("asks the person when 17TRACK cannot tell the carrier, and waits for the cadence to read again", () => {
    process.env[FLAG] = "1";
    const id = mailedWithNumber("VTAGGR0004");
    track17Read(id, "VTAGGR0004", { failure: true });
    expect(openCarrierQuestions(id)).toBe(1);
    expect((db.prepare(`SELECT body FROM app_messages WHERE condition_key = ?`).get(shipmentCarrierConditionKey(id)) as { body: string }).body).toMatch(/17TRACK could not tell/);
    expect(shipmentsToTrack().shipments.some((s) => s.shipment_id === id)).toBe(false);
  });

  it("refuses a read for a shipment its carrier's reader now reads", async () => {
    process.env[FLAG] = "1";
    const id = mailedWithNumber("VTAGGR0005");
    const { setShipmentTrackingByHand } = await import("./shipments.js");
    setShipmentTrackingByHand(id, { carrier: "dhl_supply_chain_cl", tracking_ref: "VTAGGR0005", tracking_enabled: true });
    expect(track17Read(id, "VTAGGR0005").status).toBe("conflict");
  });
});

describe("tracking window: a shipment with no news for TRACKING_WINDOW_DAYS", () => {
  const SENT = "2096-03-02";
  const dayAfter = (n: number) => addDaysIso(SENT, n);
  const mailed = (tracking: string, o: { carrier?: "dhl_supply_chain_cl"; printed?: string; sentOn?: string; today?: string } = {}) => {
    const key = orderKey();
    const payload = storeMail(key, {
      sent_at_chile: `${o.sentOn ?? SENT} 10:00`,
      shipments: [{ shipment_ref: "1", label: "Vitest old parcel", date: null, carrier: o.carrier ?? null, carrier_printed: o.printed ?? null, tracking_ref: tracking }],
    });
    applyPurchaseShipments(payload, mid("window"), o.today ?? SENT);
    return { key, id: shipmentIdOf(key) };
  };
  const passedOn = (id: number) =>
    (db.prepare(`SELECT tracking_window_passed_on AS d FROM shipments WHERE id = ?`).get(id) as { d: string | null }).d;
  const listedOn = (id: number, today: string) =>
    shipmentsToTrack(new Date(`${today}T12:00:00Z`), today).shipments.some((s) => s.shipment_id === id);

  it("stops reading and asking once the window passes, when the shipment is no longer listed either, and closes nothing", () => {
    const known = mailed("VTWINDOW0001", { carrier: "dhl_supply_chain_cl" });
    const unknown = mailed("VTWINDOW0002", { printed: "VITEST FREIGHT SA" });
    expect(openCarrierQuestions(unknown.id)).toBe(1);
    expect(listedOn(known.id, dayAfter(TRACKING_WINDOW_DAYS))).toBe(true);
    expect(openCarrierQuestions(unknown.id)).toBe(1);
    const past = dayAfter(TRACKING_WINDOW_DAYS + 1);
    expect(listedOn(known.id, past)).toBe(false);
    expect(passedOn(known.id)).toBe(past);
    // The day it passed, not the day it was noticed.
    listedOn(known.id, dayAfter(TRACKING_WINDOW_DAYS + 40));
    expect(passedOn(known.id)).toBe(past);
    expect(openCarrierQuestions(unknown.id)).toBe(0);
    expect(stateOf(known.id).state).toBe("expected");
    expect(listOpenShipments(dayAfter(TRACKING_WINDOW_DAYS)).some((s) => s.id === known.id)).toBe(true);
    expect(listOpenShipments(past).some((s) => s.id === known.id)).toBe(false);
  });

  it("the to-track task marks on a real call and writes nothing on a dry run", async () => {
    const { id } = mailed("VTWINDOW0008", { printed: "VITEST FREIGHT SA", sentOn: "2020-01-02", today: "2020-01-02" });
    const app = express();
    app.use(express.json());
    registerIngestRoutes(app);
    const server = await new Promise<Server>((resolve) => {
      const started: Server = app.listen(0, "127.0.0.1", () => resolve(started));
    });
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}${INGEST_TASKS_API_PATH}/${SHIPMENTS_TO_TRACK_TASK}`;
      const call = async (body: object) =>
        expect((await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).status).toBe(200);
      await call({ dry_run: true });
      expect(passedOn(id)).toBeNull();
      expect(openCarrierQuestions(id)).toBe(1);
      await call({});
      expect(passedOn(id)).not.toBeNull();
      expect(openCarrierQuestions(id)).toBe(0);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("says on the open shipment why its number is not read", () => {
    const unread = (id: number, today: string) => listOpenShipments(today).find((s) => s.id === id)?.tracking.unread;
    const mapped = mailed("VTWINDOW0009", { printed: "DHL EXPRESS" });
    const own = mailed("VTWINDOW0010", { carrier: "dhl_supply_chain_cl" });
    expect(unread(mapped.id, SENT)).toBe("track17_off");
    expect(unread(own.id, SENT)).toBeNull();
    // Promised for later than its window, so still listed.
    setShipmentDateByHand(own.id, dayAfter(TRACKING_WINDOW_DAYS + 5));
    db.prepare(`UPDATE shipments SET last_news_on = ? WHERE id = ?`).run(SENT, own.id);
    expect(unread(own.id, dayAfter(TRACKING_WINDOW_DAYS + 1))).toBe("window_passed");
  });

  it("asks nothing about a shipment first mailed past the window", () => {
    const { id } = mailed("VTWINDOW0003", { printed: "VITEST FREIGHT SA", today: dayAfter(400) });
    expect(passedOn(id)).toBe(dayAfter(TRACKING_WINDOW_DAYS + 1));
    expect(openCarrierQuestions(id)).toBe(0);
  });

  it("comes back into the window on a newer mail, and is asked about again", () => {
    const { key, id } = mailed("VTWINDOW0004", { printed: "VITEST FREIGHT SA" });
    listedOn(id, dayAfter(120));
    expect(openCarrierQuestions(id)).toBe(0);
    applyPurchaseShipments(
      storeMail(key, { sent_at_chile: `${dayAfter(121)} 10:00`, shipments: [{ shipment_ref: "1", label: "Vitest old parcel", date: null, carrier: null, carrier_printed: "VITEST FREIGHT SA", tracking_ref: "VTWINDOW0004" }] }),
      mid("window"),
      dayAfter(121)
    );
    expect(passedOn(id)).toBeNull();
    expect(openCarrierQuestions(id)).toBe(1);
  });

  it("counts a carrier event as news, and a row with no dated news stays in the window", () => {
    const moving = mailed("VTWINDOW0005", { carrier: "dhl_supply_chain_cl" });
    db.prepare(`UPDATE shipments SET last_event_at = ? WHERE id = ?`).run(`${dayAfter(100)}T15:00:00.000Z`, moving.id);
    expect(listedOn(moving.id, dayAfter(150))).toBe(true);
    const undated = mailed("VTWINDOW0006", { carrier: "dhl_supply_chain_cl" });
    db.prepare(`UPDATE shipments SET last_news_on = NULL WHERE id = ?`).run(undated.id);
    expect(listedOn(undated.id, dayAfter(400))).toBe(true);
  });

  it("asks nothing about a printed name mapped to a 17TRACK carrier, with 17TRACK off", () => {
    const { id } = mailed("VTWINDOW0007", { printed: "DHL EXPRESS" });
    expect(openCarrierQuestions(id)).toBe(0);
  });
});

describe("mails read in any order", () => {
  const parcel = { shipment_ref: "1", label: "Vitest any order", date: null, carrier: null, carrier_printed: null, tracking_ref: null };
  const inOrders = (mails: Partial<PurchaseShipmentsPayload>[]) =>
    [mails, [...mails].reverse()].map((order) => {
      const key = orderKey();
      for (const m of order) send(storeMail(key, { shipments: [parcel], ...m }));
      const id = shipmentIdOf(key);
      return { ...stateOf(id), passed: db.prepare(`SELECT tracking_window_passed_on FROM shipments WHERE id = ?`).pluck().get(id) };
    });

  it("keeps the earliest day an arrival is stated for, and an arrival over a cancellation", () => {
    const first = { sent_at_chile: "2020-03-05 10:00", status: "delivered" } as const;
    const arrived = { state: "delivered", delivered_on: "2020-03-05", closed_by: "mail", passed: null };
    expect(inOrders([first, { sent_at_chile: "2020-03-09 10:00", status: "delivered" }])).toEqual([arrived, arrived]);
    expect(inOrders([first, { sent_at_chile: "2020-03-04 10:00", status: "cancelled" }])).toEqual([arrived, arrived]);
    expect(inOrders([first, { sent_at_chile: "2020-03-04 10:00", status: "shipped" }])).toEqual([arrived, arrived]);
  });

  it("leaves a delivery a person closed as they left it", async () => {
    const key = orderKey();
    send(storeMail(key, { shipments: [parcel] }));
    const id = shipmentIdOf(key);
    markShipmentDeliveredByHand(id, "2096-03-07");
    send(storeMail(key, { sent_at_chile: "2096-03-05 10:00", shipments: [parcel], status: "delivered" }));
    expect(stateOf(id)).toEqual({ state: "delivered", delivered_on: "2096-03-07", closed_by: "hand" });
  });
});

describe("a shipment whose last stated day is a tracking window ago", () => {
  const today = chileCalendarTodayYmd();
  const ago = (n: number) => addDaysIso(today, -n);
  // Dated around the real today: other tests' days would list them as late.
  beforeAll(() => db.exec("SAVEPOINT vitest_history_shipments"));
  afterAll(() => db.exec("ROLLBACK TO vitest_history_shipments; RELEASE vitest_history_shipments"));
  const listed = (id: number, on = today) => listOpenShipments(on).some((s) => s.id === id);
  const file = (key: string, day: string, promised: string | null = null) => {
    send(storeMail(key, { ordered_on: null, sent_at_chile: `${day} 10:00`, shipments: [{ shipment_ref: "1", label: "Vitest history", date: promised ? { from: promised, to: promised, precision: "day" } : null, carrier: null, carrier_printed: null, tracking_ref: null }] }));
    return shipmentIdOf(key);
  };

  it("is on file and never listed, until newer mail or a later day says it is on its way", () => {
    const key = orderKey();
    const id = file(key, ago(TRACKING_WINDOW_DAYS + 30));
    expect(stateOf(id).state).toBe("expected");
    expect(listed(id)).toBe(false);
    file(key, ago(3));
    expect(listed(id)).toBe(true);
    // The other way around.
    const back = orderKey();
    file(back, ago(3));
    expect(listed(file(back, ago(TRACKING_WINDOW_DAYS + 30)))).toBe(true);
    // Ordered long ago, promised for a day to come.
    expect(listed(file(orderKey(), ago(TRACKING_WINDOW_DAYS + 30), addDaysIso(today, 10)))).toBe(true);
  });

  it("reads the same whenever its mail was imported", () => {
    const old = ago(TRACKING_WINDOW_DAYS + 1);
    const recent = ago(TRACKING_WINDOW_DAYS);
    const importedOn = (day: string, sent: string) => {
      const id = file(orderKey(), sent);
      db.prepare(`UPDATE shipments SET created_at = ? WHERE id = ?`).run(`${day} 12:00:00`, id);
      return id;
    };
    // Imported the day it was sent, by an app that followed it since, and today by a new installation.
    expect([old, today].map((day) => listed(importedOn(day, old)))).toEqual([false, false]);
    expect([recent, today].map((day) => listed(importedOn(day, recent)))).toEqual([true, true]);
    const years = ago(900);
    expect([years, today].map((day) => listed(importedOn(day, years)))).toEqual([false, false]);
  });

  it("two of the same words on the same day are listed by their order's number, whichever was filed first", () => {
    const [a, b] = [orderKey(), orderKey()];
    const day = addDaysIso(today, 5);
    const second = file(b, today, day);
    const first = file(a, today, day);
    expect(listOpenShipments(today).filter((s) => s.id === first || s.id === second).map((s) => s.id)).toEqual([first, second]);
  });
});

describe("open shipments on the calendar", () => {
  it("mutes a shipment two days past its date, keeps it listed until it is closed, and a hand date wins", () => {
    const key = orderKey();
    // Mailed before now, so the hand date set below (read now) is the later reading.
    send(storeMail(key, { ordered_on: "2026-01-01", sent_at_chile: "2026-01-01 10:00", shipments: [{ shipment_ref: "1", label: "Vitest box", date: { from: "2096-07-03", to: "2096-07-03", precision: "day" }, carrier: null, carrier_printed: null, tracking_ref: null }] }));
    const id = shipmentIdOf(key);
    const status = (today: string) => listOpenShipments(today).find((s) => s.id === id)?.status ?? null;
    expect(status("2096-07-05")).toBe("expected");
    expect(status("2096-07-06")).toBe("unconfirmed");
    expect(status("2096-07-12")).toBe("unconfirmed");
    // Listed for a tracking window after its last stated day, then of unknown outcome.
    expect(status(addDaysIso("2096-07-03", TRACKING_WINDOW_DAYS))).toBe("unconfirmed");
    expect(status(addDaysIso("2096-07-03", TRACKING_WINDOW_DAYS + 1))).toBeNull();

    const range = { from: "2096-07-01", to: "2096-12-31" };
    const [event] = deliveryEvents("2096-07-06", range).filter((e) => e.key === eventKey(id));
    expect(event).toMatchObject({
      kind: "delivery",
      date: "2096-07-03",
      direction: "none",
      counts_in_totals: false,
      amount: null,
      status: "late",
      date_certainty: "expected",
      range_to: "2096-07-03",
      detail: { kind: "delivery", label: "Vitest box", status: "unconfirmed", previous_date: null, dated: true },
    });

    setShipmentDateByHand(id, "2096-07-08");
    expect(listOpenShipments("2096-07-06").find((s) => s.id === id)).toMatchObject({ date_from: "2096-07-08", previous_date: "2096-07-03", source: "hand", status: "expected" });
    const [moved] = deliveryEvents("2096-07-06", range).filter((e) => e.key === eventKey(id));
    expect(moved?.date_certainty).toBe("fixed");
    // A new date after today ends the delay: the late delivery is upcoming again, on its new day.
    expect(moved).toMatchObject({ date: "2096-07-08", status: "upcoming" });
  });

  it("lists a shipment nobody dated apart, on no day and in no month, until a date arrives", () => {
    const key = orderKey();
    const mailed = "2096-08-01";
    send(storeMail(key, { ordered_on: mailed, sent_at_chile: `${mailed} 10:00`, shipments: [{ shipment_ref: "1", label: "Vitest undated", date: null, carrier: null, carrier_printed: null, tracking_ref: null }] }));
    const id = shipmentIdOf(key);
    expect(listOpenShipments("2096-08-10").find((s) => s.id === id)).toMatchObject({ date_from: null, date_to: null, source: null, status: "expected" });
    const range = { from: "2096-08-01", to: "2096-08-31" };
    const [event] = deliveryEvents("2096-08-10", range).filter((e) => e.key === eventKey(id));
    expect(event).toMatchObject({
      date: "2096-08-10",
      range_to: "2096-08-10",
      date_kind: "on",
      date_certainty: "estimated",
      status: "today",
      detail: { kind: "delivery", label: "Vitest undated", previous_date: null, status: "expected", dated: false },
    });
    // The calendar and the home tile list it under «No date yet», never on today or on the ruler
    // (a day the holiday list covers: the payloads read the day's holidays).
    const key0 = eventKey(id);
    const payload = buildCalendarPayloadFor("clp", "2029-08", 1, "2029-08-10");
    expect(payload.undated.map((e) => e.key)).toContain(key0);
    expect(payload.months[0]!.days.some((d) => d.events.some((e) => e.key === key0))).toBe(false);
    expect(payload.months[0]!.ranges.some((r) => r.key === key0)).toBe(false);
    const empty = { schema_version: 0, unit: "clp", months: [], undated: [] } as unknown as UpcomingPaymentsDto;
    const block = withUpcomingIncoming(empty, "2029-08-10", "clp");
    expect(block.undated.find((n) => n.key === key0)).toMatchObject({ kind: "delivery", amount: null });
    expect(block.months.some((m) => m.notes.some((n) => n.key === key0))).toBe(false);
    expect(block.timeline.ticks.some((tick) => JSON.stringify(tick).includes(key0))).toBe(false);
    // A day stated later dates it.
    setShipmentDateByHand(id, "2096-08-14");
    const [dated] = deliveryEvents("2096-08-10", range).filter((e) => e.key === eventKey(id));
    expect(dated).toMatchObject({ date: "2096-08-14", detail: { dated: true } });
  });

  it("places a late delivery on today on the calendar, and on its own day, first, in the home tile", () => {
    const key = orderKey();
    send(storeMail(key, { ordered_on: "2027-08-01", sent_at_chile: "2027-08-01 10:00", shipments: [{ shipment_ref: "1", label: "Vitest parcel", date: { from: "2027-08-03", to: "2027-08-03", precision: "day" }, carrier: null, carrier_printed: null, tracking_ref: null }] }));
    const id = shipmentIdOf(key);
    const payload = buildCalendarPayloadFor("clp", "2027-08", 1, "2027-08-04");
    const day = payload.months[0]!.days.find((d) => d.date === "2027-08-04")!;
    const event = day.events.find((e) => e.key === eventKey(id));
    expect(event).toMatchObject({ kind: "delivery", date: "2027-08-03", status: "late", amount_in_unit: null });
    expect(day.out_total).toBe(0);
    expect(day.in_total).toBe(0);

    const empty = { schema_version: 0, unit: "clp", months: [] } as unknown as UpcomingPaymentsDto;
    const month = withUpcomingIncoming(empty, "2027-08-04", "clp").months.find((m) => m.pay_month === "2027-08")!;
    expect(month.notes.find((n) => n.key === eventKey(id))).toMatchObject({ date: "2027-08-03", status: "late" });
    // Past due, so before every note that is not (a card close of the month, another delivery).
    expect(month.order.filter((r) => r.kind === "note")[0]).toEqual({ kind: "note", key: eventKey(id) });
  });

  it("reads a range on today while it runs, and once late, on its last day, in the current month", () => {
    const key = orderKey();
    send(storeMail(key, { ordered_on: "2027-07-20", sent_at_chile: "2027-07-20 10:00", shipments: [{ shipment_ref: "1", label: "Vitest range", date: { from: "2027-07-28", to: "2027-07-30", precision: "range" }, carrier: null, carrier_printed: null, tracking_ref: null }] }));
    const id = shipmentIdOf(key);
    const empty = { schema_version: 0, unit: "clp", months: [] } as unknown as UpcomingPaymentsDto;
    const noteOn = (today: string) =>
      withUpcomingIncoming(empty, today, "clp")
        .months.flatMap((m) => m.notes.map((n) => ({ month: m.pay_month, date: n.date, status: n.status, key: n.key })))
        .find((n) => n.key === eventKey(id));
    // Inside the range: on today, not late.
    expect(noteOn("2027-07-29")).toMatchObject({ month: "2027-07", date: "2027-07-29", status: "today" });
    // Past its last day, read in the next month: late, on that last day, listed in the current month.
    expect(noteOn("2027-08-02")).toMatchObject({ month: "2027-08", date: "2027-07-30", status: "late" });
  });
});

describe("POST /api/shipments/:id/…", () => {
  let server: Server;
  let base = "";
  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    registerShipmentRoutes(app);
    server = await new Promise<Server>((resolve) => {
      const started: Server = app.listen(0, "127.0.0.1", () => resolve(started));
    });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const post = (path: string, body: unknown) =>
    fetch(`${base}/api/shipments/${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

  it("sets a date, the carrier and closes by hand; refuses bad bodies, unknown and closed shipments", async () => {
    const key = orderKey();
    send(storeMail(key, { ordered_on: "2096-09-01", sent_at_chile: "2096-09-01 10:00" }));
    const id = shipmentIdOf(key);

    expect((await post(`${id}/date`, { date: "2096-09-09" })).status).toBe(200);
    expect((await post(`${id}/date`, { date: "09/09/2096" })).status).toBe(400);
    expect((await post(`${id}/tracking`, { carrier: "dhl_supply_chain_cl", tracking_ref: null, tracking_enabled: true })).status).toBe(400);
    const tracking = await post(`${id}/tracking`, { carrier: "dhl_supply_chain_cl", tracking_ref: "VTTRACK0003", tracking_enabled: true });
    expect(await tracking.json()).toMatchObject({ id, carrier: "dhl_supply_chain_cl", tracking_ref: "VTTRACK0003" });
    expect((await post(`999999999/cancel`, {})).status).toBe(404);
    const delivered = await post(`${id}/delivered`, { delivered_on: "2096-09-08" });
    expect(await delivered.json()).toEqual({ id, state: "delivered" });
    expect(stateOf(id)).toEqual({ state: "delivered", delivered_on: "2096-09-08", closed_by: "hand" });
    expect((await post(`${id}/cancel`, {})).status).toBe(409);
  });
});

describe("the store's own page states a number (shipments_to_look_up)", () => {
  const amazonShipped = (key: string): PurchaseShipmentsPayload =>
    storeMail(key, {
      store: "amazon",
      order_ref: key,
      status: "shipped",
      shipments: [{ shipment_ref: "1", label: "3 items: Vitest pans", date: null, carrier: null, carrier_printed: null, tracking_ref: null }],
    });
  const listedIds = (now: string) => shipmentsToLookUp(new Date(now)).shipments.map((s) => s.shipment_id);

  it("lists an in-transit Amazon shipment with no number once every two hours, until a number is on file", () => {
    const key = orderKey();
    send(amazonShipped(key));
    const id = shipmentIdOf(key);
    expect(shipmentsToLookUp(new Date("2096-03-05T12:00:00Z")).shipments).toContainEqual({ shipment_id: id, shipment_ref: "1", order_ref: key });
    expect(listedIds("2096-03-05T13:30:00Z")).not.toContain(id);
    expect(listedIds("2096-03-05T14:10:00Z")).toContain(id);

    // The page's answer: the number and the carrier's printed name, by the shipment's ref.
    const answer: PurchaseShipmentsPayload = {
      ...amazonShipped(key),
      ordered_on: null,
      status: null,
      sent_at_chile: "2096-03-05 11:30",
      shipments: [{ shipment_ref: "1", label: null, date: null, carrier: null, carrier_printed: "Chilexpress", tracking_ref: "VT709034930590" }],
    };
    expect(send(answer).status).toBe("applied");
    expect(db.prepare(`SELECT tracking_ref, carrier, carrier_printed FROM shipments WHERE id = ?`).get(id)).toEqual({ tracking_ref: "VT709034930590", carrier: null, carrier_printed: "Chilexpress" });
    expect(listedIds("2096-03-06T12:00:00Z")).not.toContain(id);
    // Chilexpress has its 17TRACK code on file, so nobody is asked which carrier it is.
    expect(openCarrierQuestions(id)).toBe(0);
  });

  it("leaves out other stores, unshipped orders and shipments with tracking off", () => {
    const other = orderKey();
    send(storeMail(other, { store: "mercadolibre", order_ref: other, status: "shipped" }));
    const unshipped = orderKey();
    send({ ...amazonShipped(unshipped), status: null });
    const off = orderKey();
    send(amazonShipped(off));
    db.prepare(`UPDATE shipments SET tracking_enabled = 0 WHERE id = ?`).run(shipmentIdOf(off));
    const ids = listedIds("2096-03-07T12:00:00Z");
    for (const key of [other, unshipped, off]) expect(ids).not.toContain(shipmentIdOf(key));
  });
});
