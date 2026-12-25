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
 *
 * The fund's payments on file (`Outflow`: the bank's lines, `unemploymentFundPayments.ts`) lower the
 * balance on their own day, before a statement says so. A statement's withdrawals are those payments:
 * only what they do not account for is a row of its own (`statedMovements`).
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

/** Money that left the account by a row that is no statement's (positive). */
export type Outflow = { day: string; amount: number };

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
  /** Money the statements say was taken out (positive). */
  withdrawal: number;
  /** Money the ledger already shows taken out (positive). */
  paid: number;
  /** Whether a statement contains the stretch, so that its withdrawals are all printed. */
  covered: boolean;
};

export type StatementPart = "contributions" | "withdrawal" | "brought_forward";
export type StatedMovement = { part: StatementPart; from: string | null; day: string; amount: number };

/** The statements' withdrawals of a stretch that no row on file is. */
export const withdrawalNotOnFile = (i: StatementInterval): number => Math.max(0, i.withdrawal - i.paid);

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
export function planStatementIntervals(facts: readonly UnemploymentFundStatementFact[], start: "opening" | "closing", outflows: readonly Outflow[] = []): StatementInterval[] {
  if (facts.length === 0) return [];
  const balances = statedBalances(facts);
  const balanceOn = (day: string): number => {
    const b = balances.get(day);
    if (b === undefined) throw new Error(`unemployment fund statements: no balance on ${day}`);
    return b;
  };
  const shortestFirst = [...facts].sort((a, b) => lengthOf(a) - lengthOf(b) || Number(a.contributions_derived) - Number(b.contributions_derived) || a.opened_on.localeCompare(b.opened_on));
  const paidAndCovered = (from: string | null, to: string) => ({
    paid: from == null ? 0 : outflows.filter((o) => o.day > from && o.day <= to).reduce((a, o) => a + o.amount, 0),
    covered: from != null && facts.some((f) => f.opened_on <= from && f.closed_on >= to),
  });
  let days = [...balances.keys()].sort();
  const out: StatementInterval[] = [];
  const unexplained = new Set<StatementInterval>();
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
      ...paidAndCovered(first.opened_on, firstClosing),
    });
    days = days.filter((d) => d > firstClosing);
  }
  for (const to of days) {
    const from = out.at(-1)?.to ?? null;
    const contributions = from == null ? null : contributionsBetween(shortestFirst, from, to);
    const interval = {
      from,
      to,
      balance: balanceOn(to),
      brought_forward: contributions == null ? balanceOn(to) - (from == null ? 0 : balanceOn(from)) : 0,
      contributions: contributions ?? [],
      withdrawal: 0,
      ...paidAndCovered(from, to),
    };
    out.push(interval);
    if (contributions == null) unexplained.add(interval);
  }

  // A statement prints its withdrawals as one total: what the shorter ones inside it do not account
  // for left in the stretch only it covers: when there are several, where the payments on file are, and
  // the rest where the balance fell the most.
  const periods = new Set(facts.map((f) => `${f.opened_on}|${f.closed_on}`));
  for (const f of shortestFirst) {
    const inside = out.filter((i) => i.from != null && i.from >= f.opened_on && i.to <= f.closed_on);
    let left = f.withdrawals - inside.reduce((a, i) => a + i.withdrawal, 0);
    const own = inside.filter((i) => (i.from === f.opened_on && i.to === f.closed_on) || !periods.has(`${i.from}|${i.to}`));
    for (const i of own) {
      const here = Math.max(0, Math.min(left, i.paid - i.withdrawal));
      i.withdrawal += here;
      left -= here;
    }
    if (left <= 0) continue;
    const change = (i: StatementInterval) => i.balance - balanceOn(i.from!) - contributionsOf(i) - (i === out[0] ? 0 : i.brought_forward);
    const at = own.sort((a, b) => change(a) - change(b))[0];
    if (at) at.withdrawal += left;
  }
  // A whole change brought forward is what came in beyond what is known to have gone out.
  for (const i of unexplained) i.brought_forward += Math.max(i.paid, i.withdrawal);
  return out;
}

/**
 * The movements that explain an account valued at its statements' balances, given the payments on file.
 *
 * A payment may take more than the last stated balance: the contributions and the gain since then,
 * which no statement prints yet. The balance cannot go below zero, so that part is money that came in by
 * the payment's day. The statement that later prints the stretch counts it once: it is taken from the
 * contributions printed there. What is left was gain, and stays brought forward: taking it back on the
 * closing day would be a withdrawal nobody made, which the flows pages could not explain.
 */
export function statedMovements(intervals: readonly StatementInterval[], outflows: readonly Outflow[]): StatedMovement[] {
  const out: StatedMovement[] = [];
  /** What the payments of a stretch took beyond its opening balance, by day. */
  const beyond = (opening: number, paid: readonly Outflow[]): Outflow[] => {
    let balance = opening;
    return [...paid]
      .sort((a, b) => a.day.localeCompare(b.day))
      .flatMap((o) => {
        balance -= o.amount;
        const short = Math.max(0, -balance);
        balance += short;
        return short > 0 ? [{ day: o.day, amount: short }] : [];
      });
  };
  const add = (part: StatementPart, from: string | null, day: string, amount: number) => {
    const same = out.find((m) => m.part === part && m.day === day);
    if (same) same.amount += amount;
    else if (amount !== 0) out.push({ part, from, day, amount });
  };
  for (const [n, i] of intervals.entries()) {
    const before = n === 0 ? null : intervals[n - 1];
    let contributions = contributionsOf(i);
    let brought = i.brought_forward;
    // The balance on the closing day is the statement's, whatever was paid that day.
    for (const s of beyond(before?.balance ?? 0, outflows.filter((o) => (before == null || o.day > before.to) && o.day < i.to))) {
      if (i.from != null && s.day <= i.from) {
        add("brought_forward", null, s.day, s.amount);
        continue;
      }
      const contributed = Math.min(contributions, s.amount);
      add("contributions", null, s.day, contributed);
      add("brought_forward", null, s.day, s.amount - contributed);
      contributions -= contributed;
      brought -= Math.max(0, Math.min(brought, s.amount - contributed));
    }
    add("brought_forward", i.from, i.to, brought);
    add("contributions", i.from, i.to, contributions);
    add("withdrawal", i.from, i.to, -withdrawalNotOnFile(i));
  }
  const last = intervals.at(-1);
  if (last) for (const s of beyond(last.balance, outflows.filter((o) => o.day > last.to))) add("brought_forward", null, s.day, s.amount);
  return out;
}
