/**
 * A page asked for before the install has what it is worked out from: a state of the install, not a
 * server error. It answers 409 `no_data_yet` with its `reason` (`terminalErrorHandler.ts`), which the
 * client shows as the page's empty state.
 */
import { HOME_CURRENCY } from "nw-tracker-contracts/dto/apiConstants";
import { db } from "./db.js";
import { hasStoredRates } from "./rates.js";

/**
 * `ledger`: nothing is imported or entered yet. `dollar_rate`: no dollar rate was ever loaded. `net_worth`: something is,
 * a card or a property's appraisal, and no account's money, so there is no net worth.
 */
export type NoDataReason = "ledger" | "dollar_rate" | "net_worth";

const MESSAGES: Record<NoDataReason, string> = {
  ledger: "No data yet: nothing has been imported or entered",
  dollar_rate: "No dollar rate stored yet — run the market sync",
  net_worth: "No net worth yet: no account's movements have been imported or entered",
};

export class NoDataYetError extends Error {
  constructor(readonly reason: NoDataReason) {
    super(MESSAGES[reason]);
  }
}

/** Throws while the ledger holds neither a movement nor a valuation. */
export function requireLedgerData(): void {
  const row = db.prepare(`SELECT EXISTS(SELECT 1 FROM movements) OR EXISTS(SELECT 1 FROM valuations) AS held`).get() as { held: number };
  if (row.held !== 1) throw new NoDataYetError("ledger");
}

/** Throws for a page whose net-worth series has no point while no movement is on file; with one, the hole is the caller's error. */
export function requireMovements(): void {
  if (db.prepare(`SELECT 1 FROM movements LIMIT 1`).get() === undefined) throw new NoDataYetError("net_worth");
}

/** Throws while no dollar rate was ever stored; one missing inside the series is the caller's error. */
export function requireDollarRates(): void {
  if (!hasStoredRates(HOME_CURRENCY, "usd")) throw new NoDataYetError("dollar_rate");
}
