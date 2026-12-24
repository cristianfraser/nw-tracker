/**
 * What a broker cash account's own page shows of its opening balance (`cashOpeningBalances.ts`):
 * the «balance before <day> unknown» mark and what the person entered. Read from the stored row
 * only; an account with no row has neither, so its payloads carry nothing of this.
 */
import type { CashOpeningBalanceDto } from "nw-tracker-contracts/dto/accounts";
import { cashOpeningBalance, cashOpeningCostKnown } from "./cashOpeningBalances.js";
import { HOME_CURRENCY, isHomeCurrency } from "./displayUnits.js";

export function cashOpeningBalanceDto(accountId: number): CashOpeningBalanceDto | null {
  const row = cashOpeningBalance(accountId);
  if (row == null) return null;
  return {
    first_day: row.first_day,
    missing: row.closed_at == null,
    basis: row.basis,
    amount: { value: row.amount, currency: row.currency },
    cost_applies: !isHomeCurrency(row.currency),
    cost_known: cashOpeningCostKnown(row),
    cost_currency: HOME_CURRENCY,
    by_hand:
      row.manual_amount == null
        ? null
        : {
            amount: row.manual_amount,
            acquired_on: row.manual_acquired_on,
            cost: row.manual_cost != null && row.manual_cost_currency != null ? { value: row.manual_cost, currency: row.manual_cost_currency } : null,
          },
  };
}

/** The day a cash account's «balance before … unknown» mark names; null while nothing is missing. */
export function cashBalanceMissingBeforeDay(accountId: number): string | null {
  const row = cashOpeningBalance(accountId);
  return row != null && row.closed_at == null ? row.first_day : null;
}
