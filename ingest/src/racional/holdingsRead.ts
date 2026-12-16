import { isChileanNumber, parseChileanNumber, type BrokerBalance, type BrokerHolding } from "nw-tracker-contracts";

/**
 * What Racional states the account holds: its dollar cash and its shares per stock, as two server
 * answers the app's home asks for when it is opened from the app's menu (`appData.ts` for the
 * encoding; seen 2026-12-15). Recognised by their keys, never by URL:
 *
 * - the cash answer: `cashInAccount`, `buyingPower`, `cashAvailableForWithdrawal`, `lastUpdated`, each
 *   amount a plain dollar number beside its «USD 1.234,56» rendering;
 * - the positions answer: `positions[]`, each with `assetId` (the ticker, «ZZRA») and `amountOfShares`
 *   (a number, 8 decimals) beside its «1,23456789» rendering.
 *
 * Any other shape throws: a figure that cannot be read is never guessed. `cashInAccount` is the
 * figure held to Racional's dollar cash ledger; the other two ride along as stated provenance.
 */

/** Whether a server-function result is the cash answer. */
export function isRacionalCashResult(result: Record<string, unknown> | null): boolean {
  return result != null && "cashInAccount" in result && "buyingPower" in result && "cashAvailableForWithdrawal" in result;
}

/** Whether a server-function result is the positions answer (`{positions: [...]}` and nothing else). */
export function isRacionalPositionsResult(result: Record<string, unknown> | null): boolean {
  return result != null && Array.isArray(result.positions) && Object.keys(result).length === 1;
}

/** A dollar amount stated twice (number and «USD …» rendering): both must say the same cents. */
function statedDollars(result: Record<string, unknown>, field: string): number {
  const value = result[field];
  const printed = result[`${field}Formatted`];
  if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`racional: cash answer's ${field} is not a number`);
  if (typeof printed !== "string") throw new Error(`racional: cash answer's ${field}Formatted is missing`);
  const m = /^USD\s*(-?[\d.]+(?:,\d+)?)$/.exec(printed.trim());
  if (!m || !isChileanNumber(m[1] ?? "")) throw new Error(`racional: cash answer's ${field}Formatted "${printed}" is not a dollar amount`);
  const cents = Math.round(value * 100);
  if (Math.abs(value * 100 - cents) > 1e-6) throw new Error(`racional: cash answer's ${field} ${value} has more than two decimals`);
  if (Math.round(parseChileanNumber(m[1] ?? "") * 100) !== cents) {
    throw new Error(`racional: cash answer's ${field} ${value} and its rendering "${printed}" disagree`);
  }
  return cents / 100;
}

/** The cash answer → one `broker.balances` entry in dollars. */
export function racionalCashBalance(result: Record<string, unknown>): BrokerBalance {
  if (!isRacionalCashResult(result)) throw new Error("racional: not the cash answer");
  const lastUpdated = result.lastUpdated;
  if (lastUpdated != null && (typeof lastUpdated !== "string" || Number.isNaN(Date.parse(lastUpdated)))) {
    throw new Error(`racional: cash answer's lastUpdated "${String(lastUpdated)}" is not an instant`);
  }
  const cash = statedDollars(result, "cashInAccount");
  return {
    currency: "usd",
    cash,
    stated: {
      cash_in_account: cash,
      buying_power: statedDollars(result, "buyingPower"),
      cash_available_for_withdrawal: statedDollars(result, "cashAvailableForWithdrawal"),
    },
    stated_at: typeof lastUpdated === "string" ? new Date(lastUpdated).toISOString() : null,
  };
}

/** A share count as a plain decimal string (no exponent), held to its «1,23456789» rendering. */
function sharesString(value: unknown, printed: unknown, symbol: string): string {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new Error(`racional: ${symbol}'s amountOfShares is not a non-negative number`);
  }
  const text = value.toFixed(9).replace(/0+$/, "").replace(/\.$/, "");
  if (Math.abs(Number(text) - value) > 1e-12) throw new Error(`racional: ${symbol}'s amountOfShares ${value} has more than nine decimals`);
  if (typeof printed !== "string" || !isChileanNumber(printed.trim())) {
    throw new Error(`racional: ${symbol}'s amountOfSharesFormatted "${String(printed)}" is not a number`);
  }
  if (Math.abs(parseChileanNumber(printed.trim()) - value) > 1e-8) {
    throw new Error(`racional: ${symbol}'s amountOfShares ${value} and its rendering "${printed}" disagree`);
  }
  return text;
}

/** The positions answer → the shares per symbol a `broker.holdings` carries. */
export function racionalHoldings(result: Record<string, unknown>): BrokerHolding[] {
  if (!isRacionalPositionsResult(result)) throw new Error("racional: not the positions answer");
  return (result.positions as unknown[]).map((raw, i): BrokerHolding => {
    const p = (raw ?? {}) as Record<string, unknown>;
    const symbol = typeof p.assetId === "string" ? p.assetId.trim() : "";
    if (!/^[A-Z0-9][A-Z0-9.\-]{0,14}$/.test(symbol)) throw new Error(`racional: position ${i} has no ticker in assetId ("${String(p.assetId)}")`);
    return { symbol, shares: sharesString(p.amountOfShares, p.amountOfSharesFormatted, symbol) };
  });
}

/** What one crawl staged as `holdings-<stamp>.json`. */
export type RacionalHoldingsRead = { cash: BrokerBalance; holdings: BrokerHolding[] };
