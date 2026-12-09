/**
 * The reader registry (docs/deliveries-plan.md §2.3): one reader per carrier slug the contract
 * knows (`CARRIER_SLUGS`), plus `track17`, which asks 17TRACK about a number with no carrier of its
 * own (`TRACKING_READERS`). A reader asks about one tracking number and returns what the app keeps,
 * or throws naming the carrier.
 */
import type { TrackingReader } from "nw-tracker-contracts";
import type { CarrierReader } from "./carrierRead.js";
import { readDhlSupplyChainCl } from "./dhlSupplyChainCl.js";
import { readTrack17 } from "./track17.js";

export const CARRIER_READERS: Readonly<Record<TrackingReader, CarrierReader>> = {
  dhl_supply_chain_cl: readDhlSupplyChainCl,
  track17: readTrack17,
};
