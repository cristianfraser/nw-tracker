/**
 * What Buda's API does not say of its fees: whether the amount beside one already includes it. This is the one place
 * that holds the answers, and none is confirmed: `CONFIRMED` is empty until a real event settles one (below).
 *
 * The documentation (https://api.buda.com, read 2026-12) states a withdrawal's `amount` and a `fee` «asociada a la
 * ejecución del retiro». Asking for one takes an optional `amount_includes_fee`, so both readings exist, and an answer does
 * not say which it is. A quick order («precio reservado») has the same gap: its money «a pagar y el fee» are debited.
 *
 * An order's `total_exchanged` is without its commission in the documentation's own example (3.625.000 pesos sold with one
 * of 19.937,5, 0,55 % of it), which proves little by itself.
 *
 * So nothing is assumed: the account's own balance decides. For each currency, everything that came in less everything
 * that left must be the balance the exchange states, and the fees tell the readings apart, all of the currency's questions
 * at once: one that is off cannot hide behind another. How a fee reads is a property of the API, so an answer proven in one
 * currency holds in another, whose old history may have a gap; two currencies that disagree answer nothing.
 *
 * An event missing from the history that moved exactly a fee would make the wrong reading fit. One fee alone may do that,
 * so an undocumented question needs {@link FEES_THAT_PROVE} fees in currencies that close; an order's, whose reading the
 * documentation's example shows too, needs one. What stays open holds its events, by name.
 *
 * One withdrawal settles «withdrawal» for good with four figures: the API's `amount` and `fee`, the coins its transaction
 * (`tx_hash`) paid to the target address, and how much the balance fell. Received = amount and fall = amount + fee is
 * `on_top`; received = amount − fee and fall = amount is `included`. For a quick order: its amount and `fee` here, and
 * the pesos (a purchase) or coins (a sale) the site shows it took.
 */
import { addDecimals, compareDecimals, subtractDecimals } from "nw-tracker-contracts";
import { BudaUnreadableError } from "./events.js";

/** `on_top`: the fee left besides the amount. `included`: it is part of it. */
export type FeeReading = "on_top" | "included";
export const FEE_QUESTIONS = ["withdrawal", "quick_buy", "quick_sell", "order_buy", "order_sell"] as const;
export type FeeQuestion = (typeof FEE_QUESTIONS)[number];
const FEES_THAT_PROVE = 2;
const feesNeeded = (q: FeeQuestion, reading: FeeReading): number => (q.startsWith("order_") && reading === "on_top" ? 1 : FEES_THAT_PROVE);

const CONFIRMED: Partial<Record<FeeQuestion, FeeReading>> = {};

/** What an amount and its fee took from the account: `net` without the fee, `total` with it. */
export function splitFee(amount: string, fee: string, reading: FeeReading): { net: string; total: string } {
  if (reading === "on_top") return { net: amount, total: addDecimals(amount, fee) };
  if (compareDecimals(fee, amount) >= 0) throw new BudaUnreadableError("a fee as large as the amount it would be part of");
  return { net: subtractDecimals(amount, fee), total: amount };
}

/** One change of a currency's balance; `fee`: what more left if its question reads `on_top`. */
export type BalanceMove = { currency: string; side: "in" | "out"; amount: string; fee?: { question: FeeQuestion; amount: string } };

export type CurrencyCheck = {
  currency: string;
  /** The readings under which the history makes the balance; one of no question is `{}`. */
  closes: Partial<Record<FeeQuestion, FeeReading>>[];
  /** What the history makes less the balance, each fee read as answered and an open one inside its amount; null: Buda states no balance of it. */
  difference: string | null;
  /** Money of it was moving while it was read: it says nothing this time. */
  moving: boolean;
};

export type FeeVerdict = { readings: Partial<Record<FeeQuestion, FeeReading>>; checks: CurrencyCheck[]; /** Open questions that a later read may answer. */ waiting: FeeQuestion[] };

const sum = (texts: readonly string[]) => texts.reduce(addDecimals, "0");

/** What the amounts of one currency may be off by: they are printed rounded, each once. */
const roundingOf = (currency: string, moves: number): string => (currency === "clp" ? String(moves) : (moves * 1e-8).toFixed(8)); // convention-ok: Buda states coins to eight decimals and pesos to two

export function readFees(moves: readonly BalanceMove[], balances: ReadonlyMap<string, string>, moving: ReadonlySet<string>, confirmed: FeeVerdict["readings"] = CONFIRMED): FeeVerdict {
  const gap = (a: string, b: string) => (compareDecimals(a, b) >= 0 ? subtractDecimals(a, b) : subtractDecimals(b, a));
  // A balance no event moved is a difference too.
  const held = [...balances].filter(([, amount]) => compareDecimals(amount, "0") > 0).map(([currency]) => currency);
  const read = [...new Set([...moves.map((m) => m.currency), ...held])].sort().map((currency) => {
    const own = moves.filter((m) => m.currency === currency);
    const balance = balances.get(currency) ?? null;
    const came = sum(own.filter((m) => m.side === "in").map((m) => m.amount));
    const left = sum([balance ?? "0", ...own.filter((m) => m.side === "out").map((m) => m.amount)]);
    const feesOf = (q: FeeQuestion) => own.flatMap((m) => (m.fee?.question === q ? [m.fee.amount] : []));
    const open = FEE_QUESTIONS.filter((q) => compareDecimals(sum(feesOf(q)), "0") > 0);
    const leftUnder = (w: FeeVerdict["readings"]) => sum([left, ...open.filter((q) => w[q] === "on_top").flatMap(feesOf)]);
    let ways: CurrencyCheck["closes"] = [{}];
    for (const q of open) ways = ways.flatMap((w) => (confirmed[q] ? [confirmed[q]] : (["on_top", "included"] as const)).map((r) => ({ ...w, [q]: r })));
    const rounding = roundingOf(currency, own.length);
    const closes = balance === null ? [] : ways.filter((w) => compareDecimals(gap(came, leftUnder(w)), rounding) <= 0);
    return { currency, balance, came, open, feesOf, leftUnder, closes, moving: moving.has(currency) };
  });

  const readings: FeeVerdict["readings"] = {};
  const waiting: FeeQuestion[] = [];
  for (const q of FEE_QUESTIONS) {
    const of = read.filter((c) => c.open.includes(q));
    if (of.length === 0) continue;
    const proofs = of.flatMap((c) => {
      const said = new Set(c.closes.map((w) => w[q]));
      const [only] = said;
      return !c.moving && said.size === 1 && only ? [{ reading: only, fees: c.feesOf(q).length }] : [];
    });
    const said = new Set(proofs.map((p) => p.reading));
    const [only] = said;
    const proven = said.size === 1 && only !== undefined && proofs.reduce((n, p) => n + p.fees, 0) >= feesNeeded(q, only) ? only : undefined;
    const reading = confirmed[q] ?? proven;
    if (reading) readings[q] = reading;
    else if (of.some((c) => c.moving)) waiting.push(q);
  }
  const checks = read.map((c): CurrencyCheck => {
    const left = c.leftUnder(readings);
    return { currency: c.currency, closes: c.closes, difference: c.balance === null ? null : `${compareDecimals(c.came, left) >= 0 ? "" : "-"}${gap(c.came, left)}`, moving: c.moving };
  });
  return { readings, checks, waiting };
}
