/**
 * Which bank credit is which withdrawal from an investment account (pure): the one search for money whose record names
 * no other side. A withdrawal already explained is not given to it (`checkingCartolaLoaders.ts`).
 *
 * One to one: a withdrawal explains one credit, and a credit (or one wire the bank printed in parts) has one
 * withdrawal. Pesos are exact and the day is inside the kind's window. A credit that names an institution takes only
 * that institution's withdrawals and, with none of them left, one from an account nobody has placed at an institution
 * (a cash account made by hand): the bank already says the money came from an institution, so it is no income either
 * way. Named credits choose first, then the nearest day.
 *
 *  - The withdrawals left that fit a credit are all of one institution: the nearest is taken. Which of two equal ones
 *    it is changes no figure: the credit is no income either way, and one withdrawal of those pesos from that
 *    institution is left without its credit either way. When the nearest was taken by a credit that another of the
 *    institution's also fits, the two are shared out again, so that no return is left as income by the order alone.
 *  - They are of several institutions and the credit names none: the credit waits for a person and takes nothing. It is
 *    asked again whenever another credit takes one of them.
 */
import { dayWithinWindow, daysBetweenIso } from "nw-tracker-contracts";
import { MATCH_WINDOWS } from "./windows.js";

/** How a withdrawal's day is read: `dated` to the day, `month` on an account dated by month only, `afp` a pension fund's. */
export type CapitalOutflowDating = "dated" | "month" | "afp";

export type CapitalOutflow = {
  key: string;
  /** Where the account is; one at no known institution is an institution of its own. */
  institution: string;
  /** The app cannot say where the account is: a credit that names an institution may be its. */
  unplaced: boolean;
  occurred_on: string;
  amount_clp: number;
  dating: CapitalOutflowDating;
};

export type CapitalCredit = {
  /** The credit's movement, or those of one wire the bank printed in parts. */
  movement_ids: readonly number[];
  occurred_on: string;
  amount_clp: number;
  /** The institution the bank's line names, if it names one. */
  named: string | null;
  /** The withdrawals its text may be the arrival of. */
  accepts: ReadonlySet<CapitalOutflowDating>;
  /** Credits of a lower rank choose before any of a higher one. */
  rank: number;
};

type Pair<C, O> = { credit: C; outflow: O; days: number };

function daysAllow(outflow: CapitalOutflow, creditDay: string): boolean {
  if (outflow.dating === "month") return outflow.occurred_on.slice(0, 7) === creditDay.slice(0, 7);
  return dayWithinWindow(outflow.occurred_on, creditDay, outflow.dating === "afp" ? MATCH_WINDOWS.afp_retiro_return : MATCH_WINDOWS.net_worth_capital_return);
}

function fits(credit: CapitalCredit, outflow: CapitalOutflow): boolean {
  return (
    credit.amount_clp > 0 &&
    credit.amount_clp === outflow.amount_clp &&
    credit.accepts.has(outflow.dating) &&
    (credit.named == null || credit.named === outflow.institution || outflow.unplaced) &&
    daysAllow(outflow, credit.occurred_on)
  );
}

function byChoice(a: Pair<CapitalCredit, CapitalOutflow>, b: Pair<CapitalCredit, CapitalOutflow>): number {
  return (
    a.credit.rank - b.credit.rank ||
    Number(a.credit.named == null) - Number(b.credit.named == null) ||
    a.days - b.days ||
    a.credit.occurred_on.localeCompare(b.credit.occurred_on) ||
    Math.min(...a.credit.movement_ids) - Math.min(...b.credit.movement_ids) ||
    a.outflow.occurred_on.localeCompare(b.outflow.occurred_on) ||
    a.outflow.key.localeCompare(b.outflow.key)
  );
}

export function assignCapitalReturns<C extends CapitalCredit, O extends CapitalOutflow>(
  credits: readonly C[],
  outflows: readonly O[]
): {
  /** The withdrawal each credit is; every credit of a wire printed in parts has the wire's. */
  byCredit: Map<number, O>;
  /** The withdrawals a credit fits that are of several institutions, by credit: for a person. */
  waiting: Map<number, O[]>;
} {
  const pairs: Pair<C, O>[] = credits
    .flatMap((credit) =>
      outflows.filter((o) => fits(credit, o)).map((outflow) => ({ credit, outflow, days: Math.abs(daysBetweenIso(outflow.occurred_on, credit.occurred_on)) }))
    )
    .sort(byChoice);
  const fitting = new Map<C, O[]>();
  for (const p of pairs) fitting.set(p.credit, [...(fitting.get(p.credit) ?? []), p.outflow]);
  const byCredit = new Map<number, O>();
  const takenBy = new Map<string, C>();
  const place = (credit: C, outflow: O) => {
    takenBy.set(outflow.key, credit);
    for (const id of credit.movement_ids) byCredit.set(id, outflow);
  };
  const placed = (credit: C) => credit.movement_ids.some((id) => byCredit.has(id));
  const oneInstitution = (os: readonly O[]) => new Set(os.map((o) => o.institution)).size === 1;
  /** Gives `credit` a withdrawal of `institution`, moving the credits that hold one to another that fits them. */
  const shareOut = (credit: C, institution: string, seen: Set<string>): boolean => {
    for (const o of fitting.get(credit) ?? []) {
      if (o.institution !== institution || seen.has(o.key)) continue;
      seen.add(o.key);
      const holder = takenBy.get(o.key);
      if (holder != null && !shareOut(holder, institution, seen)) continue;
      place(credit, o);
      return true;
    }
    return false;
  };
  /** The withdrawals left for a credit; those of the institution it names go before an unplaced account's. */
  const free = (credit: C): O[] => {
    const left = (fitting.get(credit) ?? []).filter((o) => !takenBy.has(o.key));
    const own = left.filter((o) => o.institution === credit.named);
    return own.length > 0 ? own : left;
  };
  const step = (): boolean => {
    const next = pairs.find((p) => {
      if (placed(p.credit)) return false;
      const left = free(p.credit);
      return left.includes(p.outflow) && oneInstitution(left);
    });
    if (next != null) {
      place(next.credit, next.outflow);
      return true;
    }
    for (const [credit, os] of fitting) {
      const [first] = os;
      if (first != null && !placed(credit) && oneInstitution(os) && shareOut(credit, first.institution, new Set())) return true;
    }
    return false;
  };
  while (step());
  const waiting = new Map<number, O[]>();
  for (const [credit] of fitting) {
    if (placed(credit)) continue;
    const left = free(credit);
    if (left.length > 0) for (const id of credit.movement_ids) waiting.set(id, [...(waiting.get(id) ?? []), ...left]);
  }
  return { byCredit, waiting };
}
