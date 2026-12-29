/**
 * An expense line's money: `amount` in the currency it happened in, and its value in a display
 * unit with how it was reached (`LineRateSource`). The one place a reader asks for a line's value
 * in a unit (`lineValueIn` / `lineConvertedIn`) or for its native amount (`lineAmount`).
 *
 * The builders reach pesos and dollars (`values.clp`, `values.usd`): a card's dollar line in pesos
 * at the rate its facturación was paid (`facturacionUsdRateWithSourceResolver`: paid / live /
 * pay_by), a dollar payment line at what was paid for it in the card's frame (`streamPaymentLineFrameResolver`: paid),
 * anything else at the day's rate (`expenseGastosAmountUsdAtDate`: day). The «line money» step
 * records them from the builders' fields, so `values.clp` is the line's pesos and `values.usd` its
 * dollars as every reader saw them before.
 *
 * A card line on a card whose billing frame is not pesos also carries its value in the frame unit:
 * its `billing_value` (the figure its facturación sums), with how that was reached
 * (`billing_rate_source`) — so in the frame unit a facturación's lines add up to its totals.
 *
 * Any other unit (EUR, …) is derived when asked, through `rates.ts` at the line's day mid: a line
 * whose pesos came from a paid / live / pay-by rate converts THOSE pesos (rate source kept), any
 * other line its own amount (rate source `day`, or `native` when it is in the unit).
 */
import type { LineConverted, LineRateSource, LineUnitValue, Money } from "nw-tracker-contracts/dto/flows";
import { convertCurrency } from "./rates.js";
import { isHomeCurrency } from "./displayUnits.js";

type MoneyFields = {
  amount_clp: number;
  amount_usd?: number | null;
  amount_usd_at_expense?: number | null;
  clp_rate_source?: LineRateSource;
  billing_value?: Money | null;
  billing_rate_source?: LineRateSource;
  amount?: Money;
  values?: Record<string, LineUnitValue>;
  occurred_on?: string;
  purchase_on?: string | null;
};

/** The line's money derived from the builders' fields (pure). */
export function lineMoneyFromBuilderFields(l: MoneyFields): { amount: Money; values: Record<string, LineUnitValue> } {
  const money = ownLineMoney(l);
  // A card line off a peso frame: its value in the frame unit is what its facturación counts.
  if (l.billing_rate_source != null) {
    const billing = l.billing_value;
    if (billing == null) throw new Error("card line with a billing rate source but no billing value");
    if (isHomeCurrency(billing.currency)) throw new Error("billing rate source hint on a peso frame (its pesos are its frame figure)");
    money.values[billing.currency] = { value: billing.value, rate_source: l.billing_rate_source };
  }
  return money;
}

function ownLineMoney(l: MoneyFields): { amount: Money; values: Record<string, LineUnitValue> } {
  if (l.amount) {
    // A builder that knows the line's own currency states it (a manual expense, in any currency):
    // its pesos and dollars are the day's unless the line is in that currency.
    const preset = l.amount;
    const reached = (code: string): LineRateSource => (preset.currency === code ? "native" : "day");
    // A card line in a third currency states how its pesos were reached (its facturación's rate).
    const values: Record<string, LineUnitValue> = {
      clp: { value: l.amount_clp, rate_source: isHomeCurrency(preset.currency) ? "native" : (l.clp_rate_source ?? "day") },
    };
    if (l.amount_usd_at_expense != null) values.usd = { value: l.amount_usd_at_expense, rate_source: reached("usd") };
    return { amount: preset, values };
  }
  const nativeUsd = l.amount_usd != null && Number.isFinite(l.amount_usd) && l.amount_usd !== 0 ? l.amount_usd : null;
  const amount: Money = nativeUsd != null ? { value: nativeUsd, currency: "usd" } : { value: l.amount_clp, currency: "clp" };
  const values: Record<string, LineUnitValue> = {
    clp: { value: l.amount_clp, rate_source: nativeUsd != null ? (l.clp_rate_source ?? "day") : "native" },
  };
  if (l.amount_usd_at_expense != null) {
    values.usd = { value: l.amount_usd_at_expense, rate_source: nativeUsd != null ? "native" : "day" };
  }
  return { amount, values };
}

/** A line once the «line money» step saw it: its money set, the builder's rate hint gone. */
export type WithLineMoney<L> = Omit<L, "clp_rate_source" | "billing_rate_source" | "amount"> & ReturnType<typeof lineMoneyFromBuilderFields>;

/** The «line money» step: every line gets its `amount` and `values`. */
export function withLineMoney<L extends MoneyFields>(lines: readonly L[]): WithLineMoney<L>[] {
  return lines.map((l) => {
    // The money fields go last (a builder that stated `amount` does not move it on the wire).
    const { clp_rate_source: _hint, billing_rate_source: _billingHint, amount: _preset, ...rest } = l;
    return { ...rest, ...lineMoneyFromBuilderFields(l) };
  });
}

/** The line in its own currency. Throws on a line the «line money» step has not seen. */
export function lineAmount(l: Pick<MoneyFields, "amount">): Money {
  if (!l.amount) throw new Error("expense line without its money (the «line money» step has not run)");
  return l.amount;
}

/** What a value lookup reads (the rest of a line is never needed). */
type LookupFields = Pick<MoneyFields, "amount" | "values" | "occurred_on" | "purchase_on"> & {
  /** A part of a linked refund is worth `factor` × what `line` is, in every unit but its own (`refundPlacement.ts`). */
  share_of?: { line: LookupFields; factor: number };
};

/** Rate sources that put a card dollar line's pesos at a facturación's own rate, not the day's. */
const FACTURACION_RATE_SOURCES: ReadonlySet<LineRateSource> = new Set(["paid", "live", "pay_by"]);

const derived = new WeakMap<object, Map<string, LineUnitValue | null>>();

/**
 * A line's value in a unit the builders did not reach (pure in the line and the stored rates): its
 * pesos when they came from a facturación's rate, else its own amount, at the line's day mid.
 */
function derivedUnitValue(l: LookupFields, unit: string): LineUnitValue | null {
  const amount = lineAmount(l);
  if (amount.currency === unit) return { value: amount.value, rate_source: "native" };
  const day = l.purchase_on ?? l.occurred_on;
  if (!day) throw new Error(`expense line without a day: cannot convert it to ${unit}`);
  const clp = l.values!.clp!;
  if (FACTURACION_RATE_SOURCES.has(clp.rate_source)) {
    const v = convertCurrency(clp.value, "clp", unit, day, { side: "mid" });
    return v == null ? null : { value: v, rate_source: clp.rate_source };
  }
  const v = convertCurrency(amount.value, amount.currency, unit, day, { side: "mid" });
  return v == null ? null : { value: v, rate_source: "day" };
}

/** The line's value in a display unit with how it was reached; null when it has none (no rate for its day). */
export function lineConvertedIn(l: LookupFields, unit: string): LineUnitValue | null {
  if (l.share_of) {
    const amount = lineAmount(l);
    if (amount.currency === unit) return { value: amount.value, rate_source: "native" };
    const v = lineConvertedIn(l.share_of.line, unit);
    return v == null ? null : { value: v.value * l.share_of.factor, rate_source: v.rate_source === "native" ? "day" : v.rate_source };
  }
  if (!l.values) throw new Error("expense line without its money (the «line money» step has not run)");
  const own = l.values[unit];
  if (own) return own;
  if (isHomeCurrency(unit) || unit === "usd") return null; // convention-ok: every line carries its peso and its dollar value; other units derive from them
  let memo = derived.get(l);
  if (!memo) derived.set(l, (memo = new Map()));
  if (!memo.has(unit)) memo.set(unit, derivedUnitValue(l, unit));
  return memo.get(unit)!;
}

/** The line's value in a display unit; null when it has none (no rate for its day). */
export function lineValueIn(l: LookupFields, unit: string): number | null {
  return lineConvertedIn(l, unit)?.value ?? null;
}

/** The wire form of a line's value in the requested unit (`converted`). */
export function lineConvertedForWire(l: LookupFields, unit: string): LineConverted | null {
  const v = lineConvertedIn(l, unit);
  return v == null ? null : { value: v.value, currency: unit, rate_source: v.rate_source };
}

/** The line's pesos (always set: the builders work in pesos). */
export function linePesos(l: LookupFields): number {
  const v = lineValueIn(l, "clp");
  if (v == null) throw new Error("expense line without its pesos");
  return v;
}
