/** Goods on their way (`shipments.ts`, docs/deliveries-plan.md §2.2): what a person says by hand. */
import type express from "express";
import {
  cancelShipmentSchema,
  markShipmentDeliveredSchema,
  setShipmentDateSchema,
  setShipmentTrackingSchema,
} from "nw-tracker-contracts/requests/shipments";
import {
  cancelShipmentByHand,
  listShipmentCarriers,
  markShipmentDeliveredByHand,
  setShipmentDateByHand,
  setShipmentTrackingByHand,
} from "../shipments.js";
import { InputError, writeHandler } from "../inputError.js";
import { parseBody } from "./shared.js";

function shipmentId(req: express.Request): number {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) throw new InputError("id must be a positive integer");
  return id;
}

// 404 for an unknown shipment; 409 for a date, delivered or cancel on one already closed.
export function registerShipmentRoutes(app: express.Express): void {
  app.get("/api/shipments/carriers", (_req, res) => {
    res.json(listShipmentCarriers());
  });
  app.post(
    "/api/shipments/:id/date",
    writeHandler((req, res) => {
      const id = shipmentId(req);
      const { date } = parseBody(setShipmentDateSchema, req);
      res.json(setShipmentDateByHand(id, date));
    })
  );
  app.post(
    "/api/shipments/:id/delivered",
    writeHandler((req, res) => {
      const id = shipmentId(req);
      const { delivered_on } = parseBody(markShipmentDeliveredSchema, req);
      res.json(markShipmentDeliveredByHand(id, delivered_on ?? null));
    })
  );
  app.post(
    "/api/shipments/:id/cancel",
    writeHandler((req, res) => {
      const id = shipmentId(req);
      parseBody(cancelShipmentSchema, req);
      res.json(cancelShipmentByHand(id));
    })
  );
  app.post(
    "/api/shipments/:id/tracking",
    writeHandler((req, res) => {
      const id = shipmentId(req);
      res.json(setShipmentTrackingByHand(id, parseBody(setShipmentTrackingSchema, req)));
    })
  );
}
