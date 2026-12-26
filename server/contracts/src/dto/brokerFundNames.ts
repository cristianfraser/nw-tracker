import type { BrokerCatalogBroker } from "../kinds/brokerCatalog.js";

/** Why the app asks which ticker a name is, instead of settling it from a public lookup (`brokerFundNames.ts`). */
export const FUND_NAME_QUESTION_REASONS = [
  "lookup_failed",
  "no_listing",
  "several_listings",
  "incomplete_answer",
  "over_the_counter",
  "no_fill_price",
  "no_price_that_day",
  "price_out_of_range",
  "other_currency",
  "broker_lists_other",
  "broker_contradicts",
  "booked_on_other",
] as const;
export type FundNameQuestionReason = (typeof FUND_NAME_QUESTION_REASONS)[number];

/** A trade that prints the name. */
export type FundNameTrade = { day: string; kind: "buy" | "sell"; units: string | null; price: number | null };

/** Which ticker is this name? One answer (`PUT /api/broker-fund-names`) settles it. */
export type BrokerFundNameQuestionDto = {
  broker: BrokerCatalogBroker;
  name: string;
  reason: FundNameQuestionReason;
  /** The currency its trades were paid in: the ticker must be quoted in it. */
  currency: string;
  /** Proposals, none of them certain. */
  candidates: { symbol: string; name: string | null; exchange: string | null }[];
  /** The trades waiting for the answer, the newest first (empty when a name on file is contradicted). */
  trades: FundNameTrade[];
};

/** A name's ticker on file. `evidence`: what a public lookup settled it with. */
export type BrokerFundNameDto = {
  broker: BrokerCatalogBroker;
  name: string;
  symbol: string;
  origin: "public_lookup" | "person" | "booked_trades";
  currency: string;
  evidence: { listing_name: string; exchange: string; day: string; price: number; low: number; high: number } | null;
  created_at: string;
};

/** `GET /api/broker-fund-names`. */
export type BrokerFundNamesResponse = { names: BrokerFundNameDto[] };
