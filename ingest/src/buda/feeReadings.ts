/**
 * Every fee Buda's API states is on top of the amount beside it. Its documentation (https://api.buda.com, read 2026-12)
 * leaves that open, so this is the one place that says it, and what proved it on a real account:
 *
 * - a withdrawal's `fee` leaves besides its `amount`: the balances close exactly so and under no other reading, and the
 *   fees entered by hand from the site are the same;
 * - a quick sale's fee leaves besides the coins of `base_amount`: the balances close exactly;
 * - a quick purchase's fee leaves besides the pesos of `quote_amount`: the balance closes, and the site's own detail panel
 *   shows the sum as paid. The least tried of the four;
 * - an order's `paid_fee`, of a purchase or a sale, is in neither `traded_amount` nor `total_exchanged`: the balances
 *   close exactly, the site's panels agree, and so does the documentation's example.
 *
 * It is checked at every read: for each currency, what came in less what left must be the balance the exchange states.
 * One that does not close is reported, and no fee is ever read another way to make it close.
 */
import { addDecimals, compareDecimals, subtractDecimals } from "nw-tracker-contracts";

/** One change of a currency's balance, its fee included. */
export type BalanceMove = { currency: string; side: "in" | "out"; amount: string };

export type CurrencyCheck = {
  currency: string;
  /** Whether the history makes the balance. */
  closes: boolean;
  /** What the history makes less the balance; null: Buda states no balance of it. */
  difference: string | null;
  /** Money of it was moving while it was read: it says nothing this time. */
  moving: boolean;
};

const sum = (texts: readonly string[]) => texts.reduce(addDecimals, "0");

/** What the amounts of one currency may be off by: they are printed rounded, each once. */
const roundingOf = (currency: string, moves: number): string => (currency === "clp" ? String(moves) : (moves * 1e-8).toFixed(8)); // convention-ok: Buda states coins to eight decimals and pesos to two

export function checkBalances(moves: readonly BalanceMove[], balances: ReadonlyMap<string, string>, moving: ReadonlySet<string>): CurrencyCheck[] {
  // A balance no event moved is a difference too.
  const held = [...balances].filter(([, amount]) => compareDecimals(amount, "0") > 0).map(([currency]) => currency);
  return [...new Set([...moves.map((m) => m.currency), ...held])].sort().map((currency): CurrencyCheck => {
    const own = moves.filter((m) => m.currency === currency);
    const balance = balances.get(currency) ?? null;
    if (balance === null) return { currency, closes: false, difference: null, moving: moving.has(currency) };
    const came = sum(own.filter((m) => m.side === "in").map((m) => m.amount));
    const left = sum([balance, ...own.filter((m) => m.side === "out").map((m) => m.amount)]);
    const over = compareDecimals(came, left) >= 0;
    const gap = over ? subtractDecimals(came, left) : subtractDecimals(left, came);
    return { currency, closes: compareDecimals(gap, roundingOf(currency, own.length)) <= 0, difference: `${over ? "" : "-"}${gap}`, moving: moving.has(currency) };
  });
}
