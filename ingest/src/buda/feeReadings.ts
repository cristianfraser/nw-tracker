/**
 * What Buda's API does not say of its fees: whether the amount beside one already includes it. This is the one place
 * that holds the answers, and none is confirmed: `CONFIRMED` is empty until a real event settles one (below).
 *
 * The documentation (https://api.buda.com, read 2026-12) states a withdrawal's `amount` and a `fee` «asociada a la
 * ejecución del retiro». Asking for one takes an optional `amount_includes_fee`, so both readings exist, and an answer does
 * not say which it is. A quick order («precio reservado») has the same gap: its money «a pagar y el fee» are debited.
 *
 * So nothing is assumed: the account's own balance decides. For each currency, everything that came in less everything
 * that left must be the balance the exchange states, and the fees tell the readings apart. A question no balance answers
 * leaves its events out, and the step fails naming them; so does a currency whose balance no reading makes.
 *
 * One withdrawal settles «withdrawal» for good with four figures: the API's `amount` and `fee`, the coins its transaction
 * (`tx_hash`) paid to the target address, and how much the balance fell. Received = amount and fall = amount + fee is
 * `on_top`; received = amount − fee and fall = amount is `included`. For a quick order: its amount and `fee` here, and
 * the pesos (a purchase) or coins (a sale) the site shows it took.
 */
import { addDecimals, compareDecimals, subtractDecimals } from "nw-tracker-contracts";

/** `on_top`: the fee left besides the amount. `included`: it is part of it. */
export type FeeReading = "on_top" | "included";
export const FEE_QUESTIONS = ["withdrawal", "quick_buy", "quick_sell"] as const;
export type FeeQuestion = (typeof FEE_QUESTIONS)[number];

const CONFIRMED: Partial<Record<FeeQuestion, FeeReading>> = {};

/** What an amount and its fee took from the account: `net` without the fee, `total` with it. */
export function splitFee(amount: string, fee: string, reading: FeeReading): { net: string; total: string } {
  if (reading === "on_top") return { net: amount, total: addDecimals(amount, fee) };
  if (compareDecimals(fee, amount) >= 0) throw new Error("a fee as large as the amount it would be part of");
  return { net: subtractDecimals(amount, fee), total: amount };
}

/** One change of a currency's balance; `fee`: what more left if its question reads `on_top`. */
export type BalanceMove = { currency: string; side: "in" | "out"; amount: string; fee?: { question: FeeQuestion; amount: string } };

export type CurrencyCheck = {
  currency: string;
  /** The readings under which the history makes the balance; one of no question is `{}`. */
  closes: Partial<Record<FeeQuestion, FeeReading>>[];
  /** What the history makes less the balance, with every open fee inside its amount. */
  difference: string;
  /** Money of it was moving while it was read: it says nothing this time. */
  moving: boolean;
};

export type FeeVerdict = { readings: Partial<Record<FeeQuestion, FeeReading>>; checks: CurrencyCheck[]; /** Open questions that a later read may answer. */ waiting: FeeQuestion[] };

const sum = (texts: readonly string[]) => texts.reduce(addDecimals, "0");

/** What the amounts of one currency may be off by: they are printed rounded, each once. */
const roundingOf = (currency: string, moves: number): string => (currency === "clp" ? String(moves) : (moves * 1e-8).toFixed(8)); // convention-ok: Buda states coins to eight decimals and pesos to two

export function readFees(moves: readonly BalanceMove[], balances: ReadonlyMap<string, string>, moving: ReadonlySet<string>, confirmed: FeeVerdict["readings"] = CONFIRMED): FeeVerdict {
  const checks: CurrencyCheck[] = [];
  const answers = new Map<FeeQuestion, Set<FeeReading>>();
  const waiting = new Set<FeeQuestion>();
  const asked = new Set<FeeQuestion>();
  for (const currency of [...new Set(moves.map((m) => m.currency))].sort()) {
    const own = moves.filter((m) => m.currency === currency);
    const balance = balances.get(currency);
    if (balance === undefined) throw new Error(`Buda states no balance of ${currency}, which its history moves`);
    const came = sum(own.filter((m) => m.side === "in").map((m) => m.amount));
    const left = sum([balance, ...own.filter((m) => m.side === "out").map((m) => m.amount)]);
    const feesOf = (q: FeeQuestion) => sum(own.flatMap((m) => (m.fee?.question === q ? [m.fee.amount] : [])));
    const open = FEE_QUESTIONS.filter((q) => compareDecimals(feesOf(q), "0") > 0);
    for (const q of open) asked.add(q);
    const gap = (a: string, b: string) => (compareDecimals(a, b) >= 0 ? subtractDecimals(a, b) : subtractDecimals(b, a));
    let ways: CurrencyCheck["closes"] = [{}];
    for (const q of open) ways = ways.flatMap((w) => (confirmed[q] ? [confirmed[q]] : (["on_top", "included"] as const)).map((r) => ({ ...w, [q]: r })));
    const rounding = roundingOf(currency, own.length);
    const closes = ways.filter((w) => compareDecimals(gap(came, sum([left, ...open.filter((q) => w[q] === "on_top").map(feesOf)])), rounding) <= 0);
    const isMoving = moving.has(currency);
    checks.push({ currency, closes, difference: `${compareDecimals(came, left) >= 0 ? "" : "-"}${gap(came, left)}`, moving: isMoving });
    for (const q of open) {
      if (isMoving) waiting.add(q);
      const said = new Set(closes.map((w) => w[q]).filter((r) => r !== undefined));
      const [only] = said;
      if (!isMoving && said.size === 1 && only) answers.set(q, (answers.get(q) ?? new Set()).add(only));
    }
  }
  const readings: FeeVerdict["readings"] = {};
  for (const q of asked) {
    const said = answers.get(q) ?? new Set();
    if (said.size > 1) throw new Error(`Buda's balances read the fee of a ${q} as on top in one currency and as included in another`);
    const reading = confirmed[q] ?? [...said][0];
    if (reading) readings[q] = reading;
  }
  return { readings, checks, waiting: [...waiting].filter((q) => readings[q] === undefined) };
}
