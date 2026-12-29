/**
 * A page asked for before the install has what it is worked out from: a state of the install, not a
 * server error. It answers 409 `no_data_yet` with its `reason` (`terminalErrorHandler.ts`), which the
 * client shows as the page's empty state.
 */
import { HOME_CURRENCY } from "nw-tracker-contracts/dto/apiConstants";
import { db } from "./db.js";
import { hasStoredRates } from "./rates.js";

/** `ledger`: nothing is imported or entered yet. `dollar_rate`: no dollar rate was ever loaded. */
export type NoDataReason = "ledger" | "dollar_rate";

export class NoDataYetError extends Error {
  constructor(readonly reason: NoDataReason) {
    super(reason === "ledger" ? "No data yet: nothing has been imported or entered" : "No dollar rate stored yet — run the market sync");
  }
}

/** Throws while the ledger holds neither a movement nor a valuation. */
export function requireLedgerData(): void {
  const row = db.prepare(`SELECT EXISTS(SELECT 1 FROM movements) OR EXISTS(SELECT 1 FROM valuations) AS held`).get() as { held: number };
  if (row.held !== 1) throw new NoDataYetError("ledger");
}

/** Throws while no dollar rate was ever stored; one missing inside the series is the caller's error. */
export function requireDollarRates(): void {
  if (!hasStoredRates(HOME_CURRENCY, "usd")) throw new NoDataYetError("dollar_rate");
}
