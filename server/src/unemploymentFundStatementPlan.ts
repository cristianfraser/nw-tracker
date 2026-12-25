/**
 * What the AFC's statements («cartolas») say between them, as one line of balances: pure, no
 * database (`unemploymentFundStatements.ts` stores the statements and writes what this returns).
 *
 * The fund mails a statement every four months and one of the whole year in February, so periods
 * overlap: September to December is printed only inside the annual one. The balances are therefore
 * taken by day, and each stretch between two of them is explained once, by the shortest statement
 * that contains it:
 * - its **contributions**, printed by month of payment, are money that came in;
 * - its **withdrawals** («uso de la cuenta») are money that went out;
 * - the rest of the change is the fund's gain less its commission.
 *
 * A stretch no statement contains (the balance held before the first one, a statement that never
 * arrived) has nothing that splits it. Its whole change is **brought forward**: money that was already
 * there when the next statement speaks, never a gain nobody stated.
 */
import { isLastCalendarDayOfMonth, monthKeyFromYmd } from "nw-tracker-contracts/formats/months";

export type UnemploymentFundStatementFact = {
  opened_on: string;
  opening: number;
  closed_on: string;
  closing: number;
  /** The day the fund made the document; null when it does not say. */
  issued_on: string | null;
  contributions: number;
  /** The 2019 layout: `contributions` is near what was credited, not it, and `months` is empty. */
  contributions_derived: boolean;
  withdrawals: number;
  /** The contributions by month of payment; they add up to `contributions`. */
  months: ReadonlyMap<string, number>;
};

/** Two statements that cannot both be right, with nothing to say which is the newer. */
export class UnemploymentFundStatementConflict extends Error {
  override name = "UnemploymentFundStatementConflict";
}

export type StatementInterval = {
  /** The day of the balance before; null when none is known. */
  from: string | null;
  to: string;
  /** The balance on `to`. */
  balance: number;
  /** Money whose origin no statement prints. Signed. */
  brought_forward: number;
  /** One entry per month of payment, or one with no month for the 2019 layout. */
  contributions: { month: string | null; amount: number }[];
  /** Money taken out (positive). */
  withdrawal: number;
};

export const contributionsOf = (i: Pick<StatementInterval, "contributions">): number => i.contributions.reduce((a, c) => a + c.amount, 0);

/** Whether `a` was made after `b`: false when either does not say. */
export function issuedAfter(a: { issued_on: string | null }, b: { issued_on: string | null }): boolean {
  return a.issued_on != null && b.issued_on != null && a.issued_on > b.issued_on;
}

/** The balance of each day the statements print one; of two figures for a day, the later document's. */
export function statedBalances(facts: readonly UnemploymentFundStatementFact[]): Map<string, number> {
  const out = new Map<string, { balance: number; issued_on: string | null }>();
  for (const f of facts) {
    for (const [day, balance] of [[f.opened_on, f.opening], [f.closed_on, f.closing]] as const) {
      const known = out.get(day);
      if (known === undefined || issuedAfter(f, known)) out.set(day, { balance, issued_on: f.issued_on });
      else if (known.balance !== balance && !issuedAfter(known, f)) {
        throw new UnemploymentFundStatementConflict(`two statements print different balances for ${day}, and nothing says which one is newer`);
      }
    }
  }
  return new Map([...out].map(([day, b]) => [day, b.balance]));
}

const lengthOf = (f: UnemploymentFundStatementFact): number => Date.parse(f.closed_on) - Date.parse(f.opened_on);

/** The contributions paid after `from` and through `to`; null when no statement prints them apart. */
function contributionsBetween(shortestFirst: readonly UnemploymentFundStatementFact[], from: string, to: string): StatementInterval["contributions"] | null {
  const monthEnds = isLastCalendarDayOfMonth(from) && isLastCalendarDayOfMonth(to);
  for (const f of shortestFirst) {
    const whole = f.opened_on === from && f.closed_on === to;
    if (f.contributions_derived) {
      if (whole) return f.contributions === 0 ? [] : [{ month: null, amount: f.contributions }];
      continue;
    }
    if (f.opened_on > from || f.closed_on < to || (!whole && !monthEnds)) continue;
    const [after, through] = [monthKeyFromYmd(from), monthKeyFromYmd(to)];
    return [...f.months].filter(([m]) => whole || (m > after && m <= through)).map(([month, amount]) => ({ month, amount }));
  }
  return null;
}

/**
 * The stretches between the statements' balances, oldest first. `start` says where the line begins:
 * at the first statement's `closing` (the account is valued from the first statement on, and what
 * it held before arrives with it), or at its `opening`.
 */
export function planStatementIntervals(facts: readonly UnemploymentFundStatementFact[], start: "opening" | "closing"): StatementInterval[] {
  if (facts.length === 0) return [];
  const balances = statedBalances(facts);
  const balanceOn = (day: string): number => {
    const b = balances.get(day);
    if (b === undefined) throw new Error(`unemployment fund statements: no balance on ${day}`);
    return b;
  };
  const shortestFirst = [...facts].sort((a, b) => lengthOf(a) - lengthOf(b) || Number(a.contributions_derived) - Number(b.contributions_derived) || a.opened_on.localeCompare(b.opened_on));
  let days = [...balances.keys()].sort();
  const out: StatementInterval[] = [];
  if (start === "closing") {
    const firstClosing = facts.map((f) => f.closed_on).reduce((a, b) => (a < b ? a : b));
    const first = shortestFirst.find((f) => f.closed_on === firstClosing)!;
    out.push({
      from: first.opened_on,
      to: firstClosing,
      balance: balanceOn(firstClosing),
      brought_forward: balanceOn(first.opened_on),
      contributions: contributionsBetween([first], first.opened_on, firstClosing) ?? [],
      withdrawal: 0,
    });
    days = days.filter((d) => d > firstClosing);
  }
  for (const to of days) {
    const from = out.at(-1)?.to ?? null;
    const contributions = from == null ? null : contributionsBetween(shortestFirst, from, to);
    out.push({
      from,
      to,
      balance: balanceOn(to),
      brought_forward: contributions == null ? balanceOn(to) - (from == null ? 0 : balanceOn(from)) : 0,
      contributions: contributions ?? [],
      withdrawal: 0,
    });
  }

  // A statement prints its withdrawals as one total: what the shorter ones inside it do not account
  // for left in the stretch only it covers, the one whose balance fell the most when there are several.
  const periods = new Set(facts.map((f) => `${f.opened_on}|${f.closed_on}`));
  for (const f of shortestFirst) {
    const inside = out.filter((i) => i.from != null && i.from >= f.opened_on && i.to <= f.closed_on);
    const left = f.withdrawals - inside.reduce((a, i) => a + i.withdrawal, 0);
    if (left <= 0) continue;
    const own = inside.filter((i) => (i.from === f.opened_on && i.to === f.closed_on) || !periods.has(`${i.from}|${i.to}`));
    const change = (i: StatementInterval) => i.balance - balanceOn(i.from!) - contributionsOf(i) - (i === out[0] ? 0 : i.brought_forward);
    const at = own.sort((a, b) => change(a) - change(b))[0];
    if (at) at.withdrawal += left;
  }
  return out;
}
