/**
 * THE seam where a credit card's value is put in a display unit. Every reader of a card's value
 * in a unit — its historical mark (`accountMarkClpAtYmd`), the daily quantity series
 * (`accountMarkDailyCache.ts`), its today value (`accountTodayValue`) and a value handed in
 * pesos (`accountValueInUnitFromClp`) — comes through here.
 *
 * A card holds sub-balances per currency (`ccOwedByCurrencyAtYmd`): each converts on its own,
 * at the debt side while owed and the asset side while in credit, so a card in USD reads its
 * dollars as dollars, never pesos ÷ a rate. `valueClp` is the card's VALUE in pesos on `ymd` (the
 * same sub-balances at the date's rate, as `accountMarkClpAtYmd` gives it — a peso quantity whatever
 * the card's billing frame): it is the answer when the unit is pesos, and a card with no walk on
 * file has that peso quantity alone, converted as one.
 */
import { HOME_CURRENCY, isHomeCurrency } from "./displayUnits.js";
import { ccOwedByCurrencyAtYmd } from "./ccOwedWalk.js";
import { convertValue } from "./valueConvert.js";
import type { CurrencyCode } from "./rates.js";

function subBalanceIn(qty: number, from: CurrencyCode, unit: CurrencyCode, ymd: string, now?: Date): number | null {
  return convertValue(qty, from, unit, ymd, qty < 0 ? "asset" : "debt", now);
}

export function cardValueInUnit(
  accountId: number,
  valueClp: number,
  ymd: string,
  unit: CurrencyCode,
  now?: Date
): number | null {
  // The peso value is already the card's value in pesos (each sub-balance at the date's rate).
  if (isHomeCurrency(unit)) return valueClp;
  const mark = ccOwedByCurrencyAtYmd(accountId, ymd);
  // No walk on file: the peso value is the only quantity there is — a peso quantity, not a frame one.
  if (mark == null) return subBalanceIn(valueClp, HOME_CURRENCY, unit, ymd, now); // convention-ok: the card's value cache is pesos by design
  let sum = 0;
  for (const [c, qty] of Object.entries(mark.owed)) {
    const v = subBalanceIn(qty, c, unit, ymd, now);
    if (v == null) return null;
    sum += v;
  }
  return sum;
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
