/**
 * Which payments into a card the bank's documents already bill: the one rule every arrival order asks
 * (a receipt or hand entry after its statement, a statement or a listing after the planted line), so
 * they end in one state. Pure.
 *
 * A payment line or a header is one payment, and a payment is held by one of them (`plantedPaymentFits`:
 * same money, the bank's day from the payment's to the window's end; a header with no day states a
 * payment of its period). Of all the
 * ways to pair them the one taken holds the most payments; then the most of the card's `settled` ones
 * (a transfer that plants no line of its own); then the most on their exact day, so a document that
 * prints a payment's day decides. Payments of one day are interchangeable: the last of them given is the one left.
 *
 * What is left without a document is a function of what is on file, never of what came first. When
 * other payments could as well be the ones left, the group is a tie: how many payments no document
 * bills is known, which ones is not. The later ones are left then, and the caller tells a person.
 */
import { plantedPaymentFits } from "../ccPlantedPayments.js";
import { sameCoin } from "../matching/money.js";

/** A payment into the card: its currency, its positive amount in it, and the day it was made. */
export type CardPaymentMade = { currency: string; amount: number; paid_on: string };

/** A document's payment, its amount positive: a payment line, or a header that prints it on no line. */
export type CardPaymentEvidence = {
  kind: "listing_line" | "statement_line" | "header";
  /** The line's id, or null for a header. */
  line_id: number | null;
  /** The statement a header is of (null: a dated leg of an undated one). */
  statement_id: number | null;
  currency: string;
  amount: number;
  date: string;
  /** A header that prints no day: the first day of a payment it can state, `date` the last. */
  from?: string;
};

export type CardPaymentTie<P> = { payments: P[]; left: P[]; evidence: CardPaymentEvidence[] };

export type CardPaymentPairing<P> = {
  held: Map<P, CardPaymentEvidence>;
  /** The payments no document bills. */
  left: Set<P>;
  ties: CardPaymentTie<P>[];
};

type Outcome = { held: number; settled: number; exact: number; left: number[]; pairs: [number, number][]; several: boolean };

const KIND_ORDER: Record<CardPaymentEvidence["kind"], number> = { listing_line: 0, statement_line: 1, header: 2 };

export function pairCardPayments<P extends CardPaymentMade & { settled: boolean }>(
  payments: readonly P[],
  evidence: readonly CardPaymentEvidence[]
): CardPaymentPairing<P> {
  const out: CardPaymentPairing<P> = { held: new Map(), left: new Set(), ties: [] };
  const fits = (p: P, e: CardPaymentEvidence): boolean =>
    e.from == null ? plantedPaymentFits(p, e) : p.currency === e.currency && sameCoin(p.amount, e.amount, e.currency) && p.paid_on >= e.from && p.paid_on <= e.date;
  const waiting = new Set([...payments].sort((a, b) => a.paid_on.localeCompare(b.paid_on) || Number(b.settled) - Number(a.settled)));
  for (const first of waiting) {
    // The payments and documents that compete with one another.
    const group = new Set([first]);
    const wanted = new Set<CardPaymentEvidence>();
    for (let before = -1; before !== group.size + wanted.size; ) {
      before = group.size + wanted.size;
      for (const e of evidence) if ([...group].some((p) => fits(p, e))) wanted.add(e);
      for (const p of waiting) if ([...wanted].some((e) => fits(p, e))) group.add(p);
    }
    const ps = [...waiting].filter((p) => group.has(p));
    for (const p of ps) waiting.delete(p);
    const es = [...wanted].sort((a, b) => a.date.localeCompare(b.date) || KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || (a.line_id ?? 0) - (b.line_id ?? 0));
    const best = bestPairing(ps, es, fits);
    for (const [p, e] of best.pairs) out.held.set(ps[p]!, es[e]!);
    const left = best.left.map((i) => ps[i]!);
    for (const p of left) out.left.add(p);
    if (best.several) out.ties.push({ payments: ps, left, evidence: es });
  }
  return out;
}

/**
 * The best pairing of one group, both in day order. A document before a payment's day fits no later
 * payment, so the search remembers only the taken ones a payment still to come could want.
 */
function bestPairing<P extends CardPaymentMade & { settled: boolean }>(
  ps: readonly P[],
  es: readonly CardPaymentEvidence[],
  fits: (p: P, e: CardPaymentEvidence) => boolean
): Outcome {
  const seen = new Map<string, Outcome>();
  const daysLeft = (o: Outcome): string => o.left.map((i) => ps[i]!.paid_on).join(" ");
  const lastOfDay = (o: Outcome): number => o.left.reduce((n, i) => n + i, 0);
  const from = (i: number, taken: readonly number[]): Outcome => {
    const p = ps[i];
    if (p == null) return { held: 0, settled: 0, exact: 0, left: [], pairs: [], several: false };
    const live = taken.filter((e) => es[e]!.date >= p.paid_on);
    const key = `${i}|${live.join(",")}`;
    const known = seen.get(key);
    if (known) return known;
    const options: Outcome[] = [];
    es.forEach((e, n) => {
      if (live.includes(n) || !fits(p, e)) return;
      const rest = from(i + 1, [...live, n].sort((a, b) => a - b));
      options.push({
        ...rest,
        held: rest.held + 1,
        settled: rest.settled + (p.settled ? 1 : 0),
        exact: rest.exact + (e.from == null && e.date === p.paid_on ? 1 : 0),
        pairs: [[i, n], ...rest.pairs],
      });
    });
    const without = from(i + 1, live);
    options.push({ ...without, left: [i, ...without.left] });
    const best = options.reduce((a, b) => {
      const d = b.held - a.held || b.settled - a.settled || b.exact - a.exact;
      if (d !== 0) return d > 0 ? b : a;
      const later = daysLeft(b).localeCompare(daysLeft(a));
      return { ...(later > 0 || (later === 0 && lastOfDay(b) > lastOfDay(a)) ? b : a), several: a.several || b.several || later !== 0 };
    });
    seen.set(key, best);
    return best;
  };
  return from(0, []);
}
