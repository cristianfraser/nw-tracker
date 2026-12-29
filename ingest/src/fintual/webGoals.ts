/**
 * The person's Fintual goals as the site's own home page lists them, asked of `/gql/` with the fields of
 * its query (`HomeIndividuals`, web bundle of 2026-12-24). Its goal ids are the API's: the balance queries
 * (`goalBalance.ts`) take the API's ids.
 */
import type { BrokerGoal, BrokerGoalsPayload } from "nw-tracker-contracts";
import { FintualSignInNeededError } from "nw-tracker-contracts/fintualSession";

/** A goal as a list of goals states it, its balance not read yet. */
export type ListedGoal = Omit<BrokerGoal, "balance">;
export type ListedGoals = { goals: ListedGoal[]; not_valued: BrokerGoalsPayload["not_valued"] };

/** The site's goal families the app values: its list, the balances' list and id field, and the API's words for the kind. */
const FAMILIES = [
  { list: "clReserves", balances: "reserveAccruedBalances", id: "reserveId", goalType: "inbox", regime: null },
  { list: "clGoals", balances: "goalAccruedBalances", id: "goalId", goalType: "investment", regime: null },
  { list: "clApvAGoalsUserApvAGoal", balances: "apvAGoalAccruedBalances", id: "apvAGoalId", goalType: "apv", regime: "a" },
  { list: "clApvBGoalsUserApvBGoal", balances: "apvBGoalAccruedBalances", id: "apvBGoalId", goalType: "apv", regime: "b" },
] as const;

const NOT_VALUED = [
  { list: "clApvDcGoalsUserApvDcGoal", kind: "APV de depósitos convenidos" },
  { list: "clCustomAllocatedInvestments", kind: "custom portfolio" },
  { list: "clGroupGoals", kind: "shared goal" },
] as const;

export const WEB_GOALS_OPERATION = "NwTrackerGoals";
export const WEB_GOALS_QUERY =
  `query ${WEB_GOALS_OPERATION} { me { id } ${[...FAMILIES, ...NOT_VALUED].map((f) => `${f.list} { id name }`).join(" ")}` +
  ` clUserLatestAccruedBalance { userAccruedBalancesBreakdown {` +
  FAMILIES.map((f) => ` ${f.balances} { ${f.id} accruedValuationAmount }`).join("") +
  ` } } }`;

const bad = (what: string): Error => new Error(`Fintual /gql ${WEB_GOALS_OPERATION}: ${what}`);

function record(value: unknown, what: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw bad(`${what} is not an object`);
  return value as Record<string, unknown>;
}

/** The entries of one list. An APV family answers its one goal, or null for a person without it. */
function entries(value: unknown, what: string): Record<string, unknown>[] {
  if (value === undefined) throw bad(`${what} is missing`);
  if (value === null) return [];
  return (Array.isArray(value) ? value : [value]).map((entry) => record(entry, `an entry of ${what}`));
}

function idOf(entry: Record<string, unknown>, field: string, what: string): string {
  const id = entry[field];
  if ((typeof id !== "string" && typeof id !== "number") || String(id) === "") throw bad(`an entry of ${what} has no ${field}`);
  return String(id);
}

/** The goals of one answer; any other shape throws. */
export function decodeFintualWebGoals(data: unknown): ListedGoals {
  const root = record(data, "the answer");
  // The site's own test of who asks: null is a visitor, whose empty lists would read as «no goals».
  if (root.me == null) {
    throw new FintualSignInNeededError(
      "Fintual answered the goals' read as a visitor's: the session kept has ended (a FINTUAL_COOKIE line in the root .env is read before the one a sign-in keeps: delete it)"
    );
  }
  const nameOf = (entry: Record<string, unknown>, what: string): string => {
    if (typeof entry.name !== "string") throw bad(`an entry of ${what} has no name`);
    return entry.name;
  };
  const latest = root.clUserLatestAccruedBalance;
  if (latest === undefined) throw bad("clUserLatestAccruedBalance is missing");
  const breakdown = latest === null ? null : record(record(latest, "clUserLatestAccruedBalance").userAccruedBalancesBreakdown, "userAccruedBalancesBreakdown");
  const goals = FAMILIES.flatMap((f) => {
    const worth = new Map(
      (breakdown === null ? [] : entries(breakdown[f.balances], f.balances)).map((b) => {
        const amount = b.accruedValuationAmount;
        const clp = typeof amount === "number" || (typeof amount === "string" && amount.trim() !== "") ? Number(amount) : NaN;
        if (!Number.isFinite(clp)) throw bad(`${f.balances}: accruedValuationAmount is not a number`);
        return [idOf(b, f.id, f.balances), clp] as const;
      })
    );
    return entries(root[f.list], f.list).map((g): ListedGoal => {
      const id = idOf(g, "id", f.list);
      // A goal nothing was ever put into has no balance: the site's home shows it as zero.
      return { goal_id: id, name: nameOf(g, f.list), goal_type: f.goalType, regime: f.regime, listed_value: worth.get(id) ?? 0, listed_by_itself: false };
    });
  });
  const not_valued = NOT_VALUED.flatMap((f) =>
    entries(root[f.list], f.list).map((g) => ({ goal_id: idOf(g, "id", f.list), name: nameOf(g, f.list), kind: f.kind }))
  );
  return { goals, not_valued };
}
