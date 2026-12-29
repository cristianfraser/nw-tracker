/**
 * One read of the person's Fintual goals: the list, then every goal's balance. The list is the API's
 * where a saved token is still taken (`goalsByToken.ts`), else the site's with the web session
 * (`webGoals.ts`); the balances are the site's either way (`goalBalance.ts`).
 */
import { fintualGoalKind, type BrokerGoal, type BrokerGoalsPayload } from "nw-tracker-contracts";
import { FintualSignInNeededError } from "nw-tracker-contracts/fintualSession";
import { AnswerNotKeptError } from "../paths.js";
import { NotStoredError, type Ask } from "../rawReadings.js";
import { ClassifiedStepError } from "../stepFailure.js";
import { goalAccruedBalanceQuery, parseFintualGoalAccruedBalance } from "./goalBalance.js";
import { API_GOALS, decodeFintualApiGoals } from "./goalsByToken.js";
import type { FintualGql } from "./gqlRequest.js";
import { decodeFintualWebGoals, WEB_GOALS_OPERATION, WEB_GOALS_QUERY, type ListedGoal, type ListedGoals } from "./webGoals.js";

export type FintualGoals = Pick<BrokerGoalsPayload, "goals" | "not_valued">;

const REFERER = "https://fintual.cl/f/";
const TIMEOUT_MS = 60_000;

/**
 * The list by the saved token, or null when there is none to use. `fetchByToken` null: a stored reading,
 * whose file says which way its list came.
 */
async function goalsByToken(ask: Ask, fetchByToken: (() => Promise<unknown>) | null): Promise<ListedGoals | null> {
  let body: unknown = null;
  if (fetchByToken !== null) {
    body = await fetchByToken();
    if (body === null) return null;
  }
  try {
    return { goals: decodeFintualApiGoals(await ask(API_GOALS, {}, () => Promise.resolve(body))), not_valued: [] };
  } catch (err) {
    if (fetchByToken === null && err instanceof NotStoredError) return null;
    throw err;
  }
}

/** A failure of the read and not of one goal: nobody is signed in, a sign-in that failed (whatever its class), an answer that could not be kept, a file that lacks one. */
const failsTheRead = (err: unknown): boolean =>
  err instanceof FintualSignInNeededError || err instanceof ClassifiedStepError || err instanceof AnswerNotKeptError || err instanceof NotStoredError;

async function withBalance(goal: ListedGoal, gql: FintualGql): Promise<BrokerGoal> {
  const { operationName, query } = goalAccruedBalanceQuery(fintualGoalKind(goal.goal_type, goal.regime));
  try {
    const data = await gql(operationName, query, { id: goal.goal_id }, { referer: REFERER, timeoutMs: TIMEOUT_MS });
    return { ...goal, balance: parseFintualGoalAccruedBalance(data, `${goal.goal_id} ${goal.name}`) };
  } catch (err) {
    if (failsTheRead(err)) throw err;
    return { ...goal, balance: { not_read: (err instanceof Error ? err.message : String(err)).slice(0, 500) } };
  }
}

export async function fetchFintualGoals(gql: FintualGql, ask: Ask, fetchByToken: (() => Promise<unknown>) | null): Promise<FintualGoals> {
  const { goals, not_valued } =
    (await goalsByToken(ask, fetchByToken)) ??
    decodeFintualWebGoals(await gql(WEB_GOALS_OPERATION, WEB_GOALS_QUERY, {}, { referer: REFERER, timeoutMs: TIMEOUT_MS }));
  const read: BrokerGoal[] = [];
  for (const goal of goals) read.push(await withBalance(goal, gql));
  return { goals: read, not_valued };
}
