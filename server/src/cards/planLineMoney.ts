/**
 * The money of an expense line a cuota plan gives (docs/history/card-billing-frame-plan.md, wave 4): a
 * plan's cuota, its «Total» row, a financed purchase's slice. A plan is a contract in its statement's
 * currency (docs/history/card-statement-streams-plan.md §C), so such a line is built in that currency, the
 * way a statement line of that stream is (a plan outside the card's frame reaches the frame at its
 * facturación's rate, `withPlanLinesInFrame` in `flowsExpenses.ts`):
 *
 * - on a peso card, its pesos (`amount_clp`) ARE its frame figure, as they always were (the «card
 *   billing values» step states its `billing_value` from them);
 * - on a card in any other frame, its own money is the plan amount (`amount`, or `amount_usd` for
 *   dollars, the statement lines' legacy path), its `billing_value` the same figure (rate source
 *   `native`), and its pesos the amount at the stored mid of the line's day (rate source `day`).
 */
import type { LineRateSource, Money } from "nw-tracker-contracts/dto/flows";
import { HOME_CURRENCY, isHomeCurrency, roundToCurrency } from "../displayUnits.js";
import { expenseGastosAmountUsdAtDate } from "../flowMoneyAtDate.js";
import { convertCurrency } from "../rates.js";

/** The builder fields of a card expense line's money (see `lineMoney.ts`). */
export type CardLineMoneyFields = {
  amount_clp: number;
  amount_usd: number | null;
  amount_usd_at_expense: number | null;
  clp_rate_source?: LineRateSource;
  billing_value?: Money;
  billing_rate_source?: LineRateSource;
  amount?: Money;
};

/**
 * A card line's own amount in pesos at the stored mid of `day` (a line not in pesos on a card whose
 * frame is not pesos: its pesos for the gastos pipeline). Throws when no rate is on file.
 */
export function nativePesosAtDay(amount: number, currency: string, day: string, what: string): number {
  const v = convertCurrency(amount, currency, HOME_CURRENCY, day, { side: "mid" });
  if (v == null || !Number.isFinite(v)) {
    throw new Error(`${what}: no ${currency.toUpperCase()}/${HOME_CURRENCY.toUpperCase()} rate on or before ${day}`);
  }
  return roundToCurrency(v, HOME_CURRENCY);
}

/**
 * The money fields of a plan line worth `value` of `currency` (the plan's, its card's frame), dated
 * `day` (the day its dollars are read at, as the builder reads them). Peso fields in the order the
 * builders always wrote them; `what` names the line in an error.
 */
export function planLineMoney(value: number, currency: string, day: string, what: string): CardLineMoneyFields {
  if (isHomeCurrency(currency)) {
    return { amount_clp: value, amount_usd: null, amount_usd_at_expense: expenseGastosAmountUsdAtDate(value, null, day) };
  }
  const own = roundToCurrency(value, currency);
  const pesos = nativePesosAtDay(own, currency, day, what);
  const usd = currency === "usd" ? own : null; // convention-ok: dollars keep their legacy path (amount_usd), as a dollar card's statement lines do
  return {
    amount_clp: pesos,
    amount_usd: usd,
    amount_usd_at_expense: expenseGastosAmountUsdAtDate(pesos, usd, day),
    clp_rate_source: "day",
    billing_value: { value: own, currency },
    billing_rate_source: "native",
    // A dollar line states its money through `amount_usd`; any other currency states it here (and a
    // line this replaces loses whatever it stated).
    amount: usd == null ? { value: own, currency } : undefined,
  };
}

/**
 * A card line's own money while the pipeline builds it — in the currency it happened in, the way
 * `lineMoney.ts` reads the builders' fields: `amount` when a builder stated it (a third currency),
 * else its dollars (`amount_usd`, the legacy dollar path), else its pesos. A plan and the lines of its
 * purchase are compared in it (a plan is a contract in its statement's currency,
 * docs/history/card-statement-streams-plan.md §C): a statement line of another stream than the card's frame
 * already states its frame figure in `billing_value`, which no plan of its own currency is in.
 */
export function draftOwnAmount(l: { amount_clp: number; amount_usd?: number | null; amount?: Money | null }): number {
  if (l.amount != null) return l.amount.value;
  return draftStatesDollars(l) ? l.amount_usd! : l.amount_clp;
}

/** The currency of {@link draftOwnAmount}. */
export function draftOwnCurrency(l: { amount_usd?: number | null; amount?: Money | null }): string {
  if (l.amount != null) return l.amount.currency;
  return draftStatesDollars(l) ? "usd" : HOME_CURRENCY; // convention-ok: dollars keep their legacy path (amount_usd), as the builders write them
}

/** Whether a line states its money in dollars (`amount_usd`, as `lineMoney.ts` reads it: non-zero). */
function draftStatesDollars(l: { amount_usd?: number | null }): boolean {
  return l.amount_usd != null && Number.isFinite(l.amount_usd) && l.amount_usd !== 0;
}

/**
 * The money a line takes from the plan line it now stands for (a card line promoted to its plan's
 * «Total» row): on a peso card the plan's pesos, its own frame figure dropped (the «card billing
 * values» step states it from the pesos); on any other card every money field of the plan line.
 */
export function moneyOfPlanLine(plan: CardLineMoneyFields): Partial<CardLineMoneyFields> {
  if (plan.billing_value == null) return { amount_clp: plan.amount_clp, billing_value: undefined };
  return {
    amount_clp: plan.amount_clp,
    amount_usd: plan.amount_usd,
    amount_usd_at_expense: plan.amount_usd_at_expense,
    clp_rate_source: plan.clp_rate_source,
    billing_value: plan.billing_value,
    billing_rate_source: plan.billing_rate_source,
    amount: plan.amount,
  };
}
