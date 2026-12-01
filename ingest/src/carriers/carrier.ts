/**
 * The carrier registry (docs/deliveries-plan.md §2.3): one reader per carrier slug the contract
 * knows (`CARRIER_SLUGS`). A reader asks the carrier about one tracking number and returns what
 * the app keeps, or throws naming the carrier.
 */
import type { CarrierSlug } from "nw-tracker-contracts";
import type { CarrierReader } from "./carrierRead.js";
import { readDhlSupplyChainCl } from "./dhlSupplyChainCl.js";

export const CARRIER_READERS: Readonly<Record<CarrierSlug, CarrierReader>> = {
  dhl_supply_chain_cl: readDhlSupplyChainCl,
};
