import type { ShipmentTrackingRead } from "nw-tracker-contracts";

/**
 * What a carrier reader returns: the contract's read without the server's identifiers, plus an
 * optional notice for the step (never sent: a reader's doubt about its own answer).
 */
export type CarrierRead = Pick<ShipmentTrackingRead, "read_at" | "status" | "status_code" | "stage" | "last_event" | "eta" | "delivered_on"> & {
  notice?: string;
};

/** What the server lists beside a number: for 17TRACK, the carrier code to register it under (null: 17TRACK detects). */
export type CarrierHint = { track17_carrier: number | null };

export type CarrierReader = (trackingRef: string, hint: CarrierHint) => Promise<CarrierRead>;

/** A reader that could not tell which carrier a number is: the server asks the person. */
export class CarrierUnidentifiedError extends Error {}
