/**
 * THE seam where a credit card's value is put in a display unit. Every reader of a card's value
 * in a unit — its historical mark (`accountMarkClpAtYmd`), the daily quantity series
 * (`accountMarkDailyCache.ts`), its today value (`accountTodayValue`) and a value handed in
 * pesos (`accountValueInUnitFromClp`) — comes through here.
 *
 * A card holds sub-balances per currency (`ccOwedByCurrencyAtYmd`): each converts on its own,
 * at the debt side while owed and the asset side while in credit, so a card in USD reads its
 * dollars as dollars, never pesos ÷ a rate. The value handed in is the card's value on `ymd` as a
 * quantity in a stated currency (`CardValue`): it is the answer when the unit is that currency and
 * the walk is not needed, and a card with no walk on file has that quantity alone, converted from
 * its own currency — a dollar card's billing total in dollars, a peso mark in pesos. A bare number
 * is read only as pesos (`cardValueInUnit`): a dollar figure read as pesos was the bug the stated
 * currency closes.
 */
import { HOME_CURRENCY, isHomeCurrency } from "./displayUnits.js";
import { ccOwedByCurrencyAtYmd } from "./ccOwedWalk.js";
import { convertValue } from "./valueConvert.js";
import type { CurrencyCode } from "./rates.js";

/** A card's value on a date as a quantity in its currency. */
export type CardValue = { readonly value: number; readonly currency: CurrencyCode };

function subBalanceIn(qty: number, from: CurrencyCode, unit: CurrencyCode, ymd: string, now?: Date): number | null {
  return convertValue(qty, from, unit, ymd, qty < 0 ? "asset" : "debt", now);
}

export function cardNativeValueInUnit(
  accountId: number,
  v: CardValue,
  ymd: string,
  unit: CurrencyCode,
  now?: Date
): number | null {
  // A peso value is already the card's value in pesos (each sub-balance at the date's rate).
  if (isHomeCurrency(unit) && isHomeCurrency(v.currency)) return v.value;
  const mark = ccOwedByCurrencyAtYmd(accountId, ymd);
  // No walk on file: the value handed in is the only quantity there is, converted from its own currency.
  if (mark == null) return subBalanceIn(v.value, v.currency, unit, ymd, now);
  let sum = 0;
  for (const [c, qty] of Object.entries(mark.owed)) {
    const x = subBalanceIn(qty, c, unit, ymd, now);
    if (x == null) return null;
    sum += x;
  }
  return sum;
}

/**
 * {@link cardNativeValueInUnit} for a value handed in as pesos — the card's value cache
 * (`valuations`, `accountMarkClpAtYmd`) is a peso quantity whatever the card's billing frame.
 */
export function cardValueInUnit(
  accountId: number,
  valueClp: number,
  ymd: string,
  unit: CurrencyCode,
  now?: Date
): number | null {
  return cardNativeValueInUnit(accountId, { value: valueClp, currency: HOME_CURRENCY }, ymd, unit, now);
}

/**
 * An amount in a card's billing frame that the card owes (or billed) on `ymd`, in `unit`: at the
 * debt side (the asset side when negative, a card in credit) unless `side` says otherwise; as it is
 * when the unit is the frame. The day-period historial (`ccDailyHistorialBlock.ts`) and the group
 * ledger's monthly lines (`ccHistorialLinesAtMonthEndsInUnit`) convert the plan debt and the plan
 * tail with it, so the two grains agree on a day.
 */
export function cardFrameOwedIn(
  amount: number | null,
  frame: CurrencyCode,
  unit: CurrencyCode,
  ymd: string,
  side?: "debt"
): number | null {
  if (amount == null || unit === frame) return amount;
  return convertValue(amount, frame, unit, ymd, side ?? (amount < 0 ? "asset" : "debt"));
}
