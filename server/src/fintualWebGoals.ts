/**
 * The person's Fintual goals with what each is worth, for the evening poll. Two ways in, in order:
 *
 * 1. the API token of an installation from when Fintual still gave one out (`fintualApiLib.ts`),
 *    for as long as it is taken;
 * 2. the web session a sign-in leaves (contracts `fintualSession.ts`): the goals the site's own home
 *    page lists, asked of `/gql/` with the fields of its query (`HomeIndividuals`, web bundle of
 *    2026-12-24). Its goal ids are the API's: the balance queries take the API's ids.
 *
 * With neither, `FintualSignInNeededError` (`fintualSignInCondition.ts`).
 */
import { FintualSignInNeededError } from "nw-tracker-contracts/fintualSession";
import { fetchFintualGqlDocument, fetchGoalsWithSavedToken, type FintualGoalRow } from "./fintualApiLib.js";

export type FintualGoalsRead = {
  goals: FintualGoalRow[];
  /** What the person holds there of a kind the app does not value, one line each. */
  notValued: string[];
};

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

const OPERATION = "NwTrackerGoals";
const QUERY =
  `query ${OPERATION} { me { id } ${[...FAMILIES, ...NOT_VALUED].map((f) => `${f.list} { id name }`).join(" ")}` +
  ` clUserLatestAccruedBalance { userAccruedBalancesBreakdown {` +
  FAMILIES.map((f) => ` ${f.balances} { ${f.id} accruedValuationAmount }`).join("") +
  ` } } }`;

const bad = (what: string): Error => new Error(`Fintual /gql ${OPERATION}: ${what}`);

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
export function decodeFintualWebGoals(data: unknown): FintualGoalsRead {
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
    return entries(root[f.list], f.list).map((g): FintualGoalRow => {
      const id = idOf(g, "id", f.list);
      // A goal nothing was ever put into has no balance: the site's home shows it as zero.
      return { id, name: nameOf(g, f.list), navClp: worth.get(id) ?? 0, navFromWeb: true, goalType: f.goalType, regime: f.regime };
    });
  });
  const notValued = NOT_VALUED.flatMap((f) =>
    entries(root[f.list], f.list).map((g) => `goal ${idOf(g, "id", f.list)} «${nameOf(g, f.list)}» is a ${f.kind}: a kind the app does not value`)
  );
  return { goals, notValued };
}

export async function readFintualGoals(): Promise<FintualGoalsRead> {
  const goals = await fetchGoalsWithSavedToken();
  if (goals !== null) return { goals, notValued: [] };
  return decodeFintualWebGoals(await fetchFintualGqlDocument(QUERY, {}, OPERATION));
}
