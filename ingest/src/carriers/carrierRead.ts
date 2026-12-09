import type { ShipmentTrackingRead } from "nw-tracker-contracts";

/**
 * What a carrier reader returns: the contract's read without the server's identifiers, plus an
 * optional notice for the step (never sent: a reader's doubt about its own answer).
 */
export type CarrierRead = Pick<ShipmentTrackingRead, "read_at" | "status" | "status_code" | "eta" | "delivered_on"> & {
  notice?: string;
};

export type CarrierReader = (trackingRef: string, fetchFn?: typeof fetch) => Promise<CarrierRead>;

/** A reader that could not tell which carrier a number is: the server asks the person. */
export class CarrierUnidentifiedError extends Error {}
