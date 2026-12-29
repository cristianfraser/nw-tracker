/**
 * Where a refund a person linked to its purchases counts as spending: in the purchases' own places
 * (`refundPurchaseIndex.ts`), so it lowers the month, the day and the category each purchase was
 * spent in. A purchase in cuotas counts whole in its month in «Total» and cuota by cuota in «Por
 * cuota»; its refund does the same, so a full refund makes every one of those months zero.
 *
 * - **How much goes to each purchase**: what the person said, else what is left of the refund dealt in
 *   proportion to what each purchase still cost, in whole coins of the refund's currency. The refunds
 *   take their part in the order they were linked. A part never exceeds what its purchase still cost
 *   nor what is left of the refund, whatever a later document changed: what does not fit, like what
 *   was never linked, stays in the refund's own month.
 * - **What a part is worth**: in the refund's currency, its coins; in any other unit, the same share of
 *   what the purchase counted there. So a purchase in dollars paid back in dollars at another day's
 *   rate nets to zero in pesos too. What the rate moved is in the flows overview's `refunds_moved`.
 *
 * The refund's own line is not changed: it is what the card's facturación, the ledger and «Últimos
 * movimientos» list. Its parts hang from it (`spending_lines`) and {@link spendingLines} puts them in
 * its place for whoever counts spending.
 */
import type { Money } from "nw-tracker-contracts/dto/flows";
import { isCcExpenseTotalsExcludedSlug } from "./ccExpenseCategories.js";
import { gastosSumMonthForLine, type CcExpenseGastosScope, type CcInstallmentGastosMode } from "./ccExpensePeriodMonth.js";
import { fromMinorIn, roundToCurrency, roundToMinorIn } from "./displayUnits.js";
import type { FlowCcExpenseLineRow, RefundedPurchaseRef } from "./expenseLineTypes.js";
import { lineAmount, lineConvertedIn, lineValueIn } from "./lineMoney.js";
import type { RefundPurchase } from "./refundPurchaseIndex.js";

type Line = FlowCcExpenseLineRow;

const MODES = ["total", "split"] as const satisfies readonly CcInstallmentGastosMode[];

/** A share this near to nothing is rounding. */
const SHARE_EPS = 1e-9;

/** A link as it is asked for: the purchase it found (null = none stands for it) and the part the person said, in the refund's coins. */
export type AskedPart = { purchase: RefundPurchase | null; statedCoins: number | null };

export type RefundAllocation = {
  refund: Line;
  /** What each purchase gets, in the refund's coins (never zero). */
  parts: { purchase: RefundPurchase; coins: number; stated: boolean }[];
  /** A link got nothing: its purchase is gone, or nothing was left of it or of the refund. */
  broken: boolean;
  /** Where the parts count, by installment mode. */
  shares: { place: Line; purchase: RefundPurchase; mode: CcInstallmentGastosMode; coins: number; fraction: number }[];
  /** What stays in the refund's own month, in its coins, by installment mode. */
  rest: Record<CcInstallmentGastosMode, number>;
};

/** `total` coins dealt over `caps` in proportion to them, none beyond its cap; the odd coins go to the largest remainders, then the first. */
export function dealCoins(total: number, caps: readonly number[]): number[] {
  const sum = caps.reduce((s, c) => s + c, 0);
  if (total >= sum) return [...caps];
  const exact = caps.map((c) => (total * c) / sum);
  const out = exact.map((e, i) => Math.min(caps[i]!, Math.floor(e)));
  let left = total - out.reduce((s, c) => s + c, 0);
  const order = caps.map((_, i) => i).sort((a, b) => exact[b]! - Math.floor(exact[b]!) - (exact[a]! - Math.floor(exact[a]!)) || a - b);
  while (left > 0) {
    for (const i of order) {
      if (left > 0 && out[i]! < caps[i]!) {
        out[i]! += 1;
        left -= 1;
      }
    }
  }
  return out;
}

/** What `line` counts for in the refund's currency, in its coins; 0 when no rate is on file. */
function coinsOf(line: Line, currency: string): number {
  const v = lineValueIn(line, currency);
  return v == null ? 0 : roundToMinorIn(v, currency);
}

/** What is still not paid back of each purchase and of each of its places, as shares of them. */
class Outstanding {
  private readonly left = new Map<object, number>();

  of(what: Line | RefundPurchase, purchase: RefundPurchase, mode: CcInstallmentGastosMode | "whole"): number {
    return this.left.get(this.key(what, mode)) ?? 1 - purchase.bankRefunded;
  }

  take(what: Line | RefundPurchase, purchase: RefundPurchase, mode: CcInstallmentGastosMode | "whole", share: number): void {
    const left = this.of(what, purchase, mode) - share;
    this.left.set(this.key(what, mode), left < SHARE_EPS ? 0 : left);
  }

  /** One slot per place and mode: a plain purchase's line counts in both. */
  private readonly slots = new Map<object, Map<string, object>>();
  private key(what: object, mode: string): object {
    let modes = this.slots.get(what);
    if (!modes) this.slots.set(what, (modes = new Map()));
    let slot = modes.get(mode);
    if (!slot) modes.set(mode, (slot = {}));
    return slot;
  }
}

/** The purchase's whole cost in the refund's coins, as its places in «Total» add up (its cuotas when it has no whole price). */
function costCoins(p: RefundPurchase, currency: string): number {
  const costed = p.places.total.length > 0 ? p.places.total : p.places.split;
  return costed.reduce((s, l) => s + coinsOf(l, currency), 0);
}

/** What a refund in `currency` may still pay back of a purchase of which the share `left` is outstanding, in coins. */
export function refundableCoins(p: RefundPurchase, currency: string, left: number): number {
  return Math.round(costCoins(p, currency) * left);
}

/**
 * Deals every linked refund, in the order given (the order they were linked in). `outstanding` answers
 * what is left of a purchase after all of them, as a share of its cost.
 */
export function allocateRefunds(asked: readonly { refund: Line; links: readonly AskedPart[] }[]): {
  allocations: RefundAllocation[];
  outstanding: (p: RefundPurchase) => number;
} {
  const outstanding = new Outstanding();
  const allocations = asked.map(({ refund, links }): RefundAllocation => {
    const { value, currency } = lineAmount(refund);
    const whole = roundToMinorIn(-value, currency);
    let left = whole;
    const room = (p: RefundPurchase) => refundableCoins(p, currency, outstanding.of(p, p, "whole"));
    const coins = links.map(() => 0);
    links.forEach((l, i) => {
      if (l.purchase == null || l.statedCoins == null) return;
      coins[i] = Math.min(l.statedCoins, room(l.purchase), left);
      left -= coins[i]!;
    });
    const unsaid = links.flatMap((l, i) => (l.purchase != null && l.statedCoins == null ? [i] : []));
    dealCoins(left, unsaid.map((i) => room(links[i]!.purchase!))).forEach((c, k) => (coins[unsaid[k]!] = c));

    const parts: RefundAllocation["parts"] = [];
    const shares: RefundAllocation["shares"] = [];
    links.forEach((l, i) => {
      const p = l.purchase;
      const part = coins[i]!;
      if (p == null || part === 0) return;
      parts.push({ purchase: p, coins: part, stated: l.statedCoins != null });
      const cost = costCoins(p, currency);
      for (const mode of MODES) {
        const places = p.places[mode];
        const worth = places.map((pl) => coinsOf(pl, currency));
        const caps = places.map((pl, k) => Math.round(worth[k]! * outstanding.of(pl, p, mode)));
        dealCoins(part, caps).forEach((c, k) => {
          if (c === 0) return;
          const fraction = c / worth[k]!;
          shares.push({ place: places[k]!, purchase: p, mode, coins: c, fraction });
          outstanding.take(places[k]!, p, mode, fraction);
        });
      }
      outstanding.take(p, p, "whole", part / cost);
    });
    const placed = (mode: CcInstallmentGastosMode) => shares.reduce((s, x) => (x.mode === mode ? s + x.coins : s), 0);
    return {
      refund,
      parts,
      broken: coins.some((c) => c === 0),
      shares,
      rest: { total: whole - placed("total"), split: whole - placed("split") },
    };
  });
  return { allocations, outstanding: (p) => outstanding.of(p, p, "whole") };
}

/** The money of a part of the refund: `factor` × what `of` counts in every unit but the refund's own. */
function lineWorth(refund: Line, of: Line, coins: number, factor: number): Partial<Line> {
  const { value, currency } = lineAmount(refund);
  const amount: Money = { value: -fromMinorIn(coins, currency), currency };
  const share_of = { line: of, factor };
  const values = Object.fromEntries(
    [...new Set([...Object.keys(of.values ?? {}), currency])].flatMap((unit) => {
      const v = lineConvertedIn({ amount, share_of }, unit);
      return v == null ? [] : [[unit, v]];
    })
  );
  const billing = refund.billing_value;
  return {
    amount,
    values,
    share_of,
    amount_clp: Math.round(values.clp!.value),
    amount_usd: null,
    amount_usd_at_expense: values.usd?.value ?? null,
    ...(billing ? { billing_value: { value: roundToCurrency(billing.value * (amount.value / value), billing.currency), currency: billing.currency } } : {}),
  };
}

/** The purchase as the refund's row names it. */
export function refundedPurchaseOf(line: Line, day: string): NonNullable<Line["refund_of"]> {
  return {
    line_id: line.statement_line_id,
    purchase_key: line.purchase_key,
    purchase_date: day,
    merchant: line.merchant,
    ...(line.display_merchant != null ? { display_merchant: line.display_merchant } : {}),
    ...(line.payment_name != null ? { payment_name: line.payment_name } : {}),
    ...(line.link_label != null ? { link_label: line.link_label } : {}),
    ...(line.payment_receipt != null ? { payment_receipt: line.payment_receipt } : {}),
    manual: true,
  };
}

/** The refund's line as the ledger lists it, with its purchases named and its spending lines hanging from it. */
export function placeRefund(a: RefundAllocation, receivedOn: string): Line {
  const { refund_suggestion: _asked, ...refund } = a.refund;
  const { currency, value } = lineAmount(a.refund);
  const whole = roundToMinorIn(-value, currency);
  const named = {
    refund_purchases: a.parts.map(
      ({ purchase, coins, stated }): RefundedPurchaseRef => ({
        ...refundedPurchaseOf(purchase.line, purchase.day),
        flow_id: purchase.flow_id,
        amount: { value: fromMinorIn(coins, currency), currency },
        ...(stated ? { stated: true as const } : {}),
      })
    ),
    ...(a.broken ? { refund_link_broken: true as const } : {}),
  };

  const spending: Line[] = [];
  const add = (line: Line, scope: CcExpenseGastosScope | undefined, rest: boolean) =>
    spending.push({
      ...line,
      ...named,
      ...(scope ? { gastos_scope: scope } : {}),
      can_delete: false,
      refund_part: {
        seq: spending.length + 1,
        received_on: receivedOn,
        whole: { value: fromMinorIn(whole, currency), currency },
        ...(rest ? { rest: true as const } : {}),
      },
    });
  const inMode = (m: CcInstallmentGastosMode) => a.shares.filter((s) => s.mode === m);
  const total = inMode("total");
  const split = inMode("split");
  // A purchase that counts in the same lines in both modes has one part for both.
  const same = total.length === split.length && total.every((s, i) => s.place === split[i]!.place && s.coins === split[i]!.coins);
  for (const s of same ? total : [...total, ...split]) {
    const month = gastosSumMonthForLine(s.place, s.mode);
    const part: Line = {
      ...withPurchaseCategory(refund, s.place.category_slug),
      ...lineWorth(a.refund, s.place, s.coins, -s.fraction),
      expense_month: month,
      billing_month: month,
      purchase_month: month,
      occurred_on: s.place.occurred_on,
      purchase_on: s.place.purchase_on,
      big_group_slug: s.place.big_group_slug,
      refund_of: refundedPurchaseOf(s.purchase.line, s.purchase.day),
    };
    add(part, same ? undefined : `${s.mode}_only`, false);
  }
  const rests: { coins: number; scope: CcExpenseGastosScope | undefined }[] =
    a.rest.total === a.rest.split
      ? [{ coins: a.rest.total, scope: undefined }]
      : MODES.map((m) => ({ coins: a.rest[m], scope: `${m}_only` as const }));
  for (const r of rests) if (r.coins > 0) add({ ...refund, ...lineWorth(a.refund, a.refund, r.coins, r.coins / whole) }, r.scope, true);

  // Wholly paid back into one category, the refund reads that category wherever it is listed.
  const slugs = new Set(spending.map((s) => (s.category_from_purchase ? s.category_slug : null)));
  const [only] = slugs;
  const line = slugs.size === 1 && only != null && !isCcExpenseTotalsExcludedSlug(only) ? withPurchaseCategory(refund, only) : refund;
  const one = a.parts.length === 1 ? a.parts[0]!.purchase : null;
  return { ...line, ...named, ...(one ? { refund_of: refundedPurchaseOf(one.line, one.day) } : {}), spending_lines: spending };
}

/** The refund in its purchase's category: nothing filed on the refund, nor a rule of its shop, decides it. */
function withPurchaseCategory(refund: Line, slug: string): Line {
  const { category_vendor: _v, category_by_rule: _r, category_link: _l, category_specific: _s, ...rest } = refund;
  return { ...rest, category_slug: slug, category_from_purchase: true };
}

/**
 * The lines as spending counts them: a refund linked to its purchases gives way to its parts
 * ({@link placeRefund}); every other line is itself. Whatever sums, groups or lists spending by month,
 * day or category reads its lines through this; the ledger's readers (a facturación, «Últimos
 * movimientos», what a card owes) do not.
 */
export function spendingLines<L extends { spending_lines?: readonly object[] }>(lines: readonly L[]): readonly L[] {
  if (!lines.some((l) => l.spending_lines != null)) return lines;
  // The parts are lines of the same shape as the refund they stand in for.
  return lines.flatMap((l) => (l.spending_lines as readonly L[] | undefined) ?? [l]);
}

/**
 * What refunds paid back of each line the allocations reach, for its row: every refund's part of that line,
 * in the refund's money, and whether nothing is left of it. A line that counts in both modes is read once.
 */
export function refundedLines(allocations: readonly { allocation: RefundAllocation; receivedOn: string }[]): Map<Line, NonNullable<Line["refunded"]>> {
  const seen = new Map<Line, { mode: CcInstallmentGastosMode; share: number; refunds: NonNullable<Line["refunded"]>["refunds"] }>();
  for (const { allocation, receivedOn } of allocations) {
    const { currency } = lineAmount(allocation.refund);
    for (const s of allocation.shares) {
      const at = seen.get(s.place) ?? { mode: s.mode, share: s.purchase.bankRefunded, refunds: [] };
      seen.set(s.place, at);
      if (at.mode !== s.mode) continue;
      at.share += s.fraction;
      at.refunds.push({ received_on: receivedOn, amount: { value: fromMinorIn(s.coins, currency), currency } });
    }
  }
  return new Map([...seen].map(([line, at]) => [line, { refunds: at.refunds, whole: at.share > 1 - SHARE_EPS }]));
}
