/**
 * Which payments the app plants on a card (a receipt's, a hand entry's) its statements already bill:
 * the one rule both arrival orders ask, so they end in one state. The listing planner asks it when a
 * payment is planted after its statement (`listingLinePlan.ts` 3c), the statement planner when the
 * statement comes after the planted line (`statementLinePlan.ts` 3b). Pure.
 *
 * A payment line or a header is one payment. The card's other payments of the same money take theirs
 * first, in payment order: a line still in a listing bucket before a statement's, then a header that
 * prints its payment on no line. A planted payment takes a statement's line or a header only among
 * those left. When fewer headers are left than planted payments of different days that fit them, the
 * documents do not say whose the header is: nothing is paired, and they are named for a person.
 */
import { plantedPaymentFits } from "../ccPlantedPayments.js";

/** A payment into the card: its currency, its positive amount in it, and the day it was made. */
export type CardPaymentMade = { currency: string; amount: number; paid_on: string };

/** A payment line on file, its amount signed as stored (a credit is negative). */
export type CardPaymentLineOnFile = { id: number; source: "listing" | "statement"; currency: string; amount: number; date: string | null };

export type PlantedPaymentHolders<P, L, H> = {
  held: ({ payment: P; line: L } | { payment: P; header: H })[];
  ambiguous: { payments: P[]; headers: H[] }[];
};

export function plantedPaymentHolders<P extends CardPaymentMade, L extends CardPaymentLineOnFile, H extends CardPaymentMade>(input: {
  /** The planted payments to settle, in the order they reached the card. */
  planted: readonly P[];
  /** The card's other payments, none of them planted here. */
  others: readonly CardPaymentMade[];
  /** The payment lines on file, without the planted ones. */
  lines: readonly L[];
  /** The dated header payments no line of their own statement carries. */
  headers: readonly H[];
}): PlantedPaymentHolders<P, L, H> {
  const byDay = <T extends { paid_on: string }>(ps: readonly T[]): T[] => [...ps].sort((a, b) => a.paid_on.localeCompare(b.paid_on));
  const headers = byDay(input.headers);
  const linesLeft = new Set(input.lines);
  const headersLeft = new Set(headers);
  const fitsHeader = (p: CardPaymentMade, h: H): boolean => plantedPaymentFits(p, { currency: h.currency, amount: h.amount, date: h.paid_on });
  const takeLine = (p: CardPaymentMade, source: L["source"]): L | undefined => {
    const [line] = [...linesLeft]
      .filter((l) => l.source === source && l.date != null && plantedPaymentFits(p, { currency: l.currency, amount: -l.amount, date: l.date }))
      .sort((a, b) => a.date!.localeCompare(b.date!) || a.id - b.id);
    if (line) linesLeft.delete(line);
    return line;
  };

  for (const p of byDay(input.others)) {
    if (takeLine(p, "listing") ?? takeLine(p, "statement")) continue;
    const header = headers.find((h) => headersLeft.has(h) && fitsHeader(p, h));
    if (header) headersLeft.delete(header);
  }

  const out: PlantedPaymentHolders<P, L, H> = { held: [], ambiguous: [] };
  const unlisted: P[] = [];
  for (const p of byDay(input.planted)) {
    const line = takeLine(p, "statement");
    if (line) out.held.push({ payment: p, line });
    else unlisted.push(p);
  }

  // The planted payments and headers that compete with one another, group by group.
  const waiting = new Set(unlisted);
  for (const first of unlisted) {
    if (!waiting.has(first)) continue;
    const payments = new Set([first]);
    const wanted = new Set<H>();
    for (let before = -1; before !== payments.size + wanted.size; ) {
      before = payments.size + wanted.size;
      for (const h of headersLeft) if ([...payments].some((p) => fitsHeader(p, h))) wanted.add(h);
      for (const p of waiting) if ([...wanted].some((h) => fitsHeader(p, h))) payments.add(p);
    }
    for (const p of payments) waiting.delete(p);
    if (wanted.size === 0) continue;
    // Both in day order, and every payment waits the same days: the earliest header left is the one to take.
    const group = unlisted.filter((p) => payments.has(p));
    const free = headers.filter((h) => wanted.has(h));
    const pairs: { payment: P; header: H }[] = [];
    for (const payment of group) {
      const at = free.findIndex((h) => fitsHeader(payment, h));
      if (at >= 0) pairs.push({ payment, header: free.splice(at, 1)[0]! });
    }
    // Payments of one day and amount are interchangeable: the first ones take the headers there are.
    if (pairs.length === group.length || group.every((p) => p.paid_on === first.paid_on)) out.held.push(...pairs);
    else out.ambiguous.push({ payments: group, headers: headers.filter((h) => wanted.has(h)) });
    for (const h of wanted) headersLeft.delete(h);
  }
  return out;
}
