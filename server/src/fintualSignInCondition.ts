/**
 * The condition {@link FINTUAL_LOGIN_CONDITION_KEY}: nothing here is signed in to Fintual any more, so
 * its goals are not read until a person signs in. Raised by the first of ingest's reads that says so
 * (not again by each later one, `fintualGoalsRead.ts`) and resolved by the next read of the goals that
 * arrives (`fintualGoalsApply.ts`). While it is open the same failures raise no `sync:fintual`
 * (`syncSourceFailures.ts`).
 */
import { FINTUAL_SESSION_COMMAND } from "nw-tracker-contracts/fintualSession";
import { raiseConditionOnce, resolveAppMessages } from "./appMessages.js";

export const FINTUAL_LOGIN_CONDITION_KEY = "fintual-login";
const FINTUAL_LOGIN_TITLE = "Fintual needs a sign-in";

export function resolveFintualLoginCondition(): void {
  resolveAppMessages(FINTUAL_LOGIN_CONDITION_KEY);
}

/** `why`: what the failed read said. */
export function raiseFintualLoginCondition(why: string): void {
  raiseConditionOnce(
    FINTUAL_LOGIN_CONDITION_KEY,
    FINTUAL_LOGIN_TITLE,
    `${why}\nThe goals' values are not read meanwhile, nor the dollar wallet, its positions and Fintual's list of assets. ` +
      `To sign in, on the computer that runs ingest: ${FINTUAL_SESSION_COMMAND}`,
    { jobId: null }
  );
}
