/** Why an account's value cannot be stated whole (server `valuationIncomplete.ts`). */
export type ValuationIncompleteReason = "goal_not_declared" | "price_history_missing" | "cost_unknown" | "coin_cost_unknown" | "units_unknown";

/** One account a return leaves out, wholly, for its shares or coins of unknown cost (`cost_unknown`, `coin_cost_unknown`), or for the dividends of shares nothing counts (`units_unknown`). */
export interface ValuationIncompleteAccountDto {
  account_id: number;
  name: string;
  reason: ValuationIncompleteReason;
  /** The first day the state applies to. */
  from_day: string;
  /** The last day it applies to; null while it lasts. */
  to_day: string | null;
  /** `cost_unknown`, `coin_cost_unknown`: the units of unknown cost still held. */
  unknown_cost_units?: number;
}

/**
 * The accounts whose valuation is incomplete among the ones a payload states a return over: their
 * incomplete part is in its values and out of its P/L, % and capital flows. Absent when there is none.
 */
export interface ValuationIncompleteBlockDto {
  accounts: ValuationIncompleteAccountDto[];
}
