import type { ShipmentTrackingRead } from "nw-tracker-contracts";

/** What a carrier reader returns: the contract's read without the server's identifiers. */
export type CarrierRead = Pick<ShipmentTrackingRead, "read_at" | "status" | "status_code" | "eta" | "delivered_on">;

export type CarrierReader = (trackingRef: string, fetchFn?: typeof fetch) => Promise<CarrierRead>;
