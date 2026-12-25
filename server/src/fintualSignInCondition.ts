/**
 * The condition {@link FINTUAL_LOGIN_CONDITION_KEY}: nothing here is signed in to Fintual any more, so
 * its goals are not read until a person signs in. Raised by the first poll that finds so (not again
 * by each later one) and resolved by the next poll that reads the goals. While it is open the same
 * failures raise no `sync:fintual` (`syncSourceFailures.ts`).
 *
 * The server itself never sends the password: the sign-in it once made (`POST /api/access_tokens`)
 * is gone from the site (404 «No route matches», 2026-12-24), and a sync that asks every 15 minutes
 * is no place to try another.
 */
import { FintualSignInNeededError } from "nw-tracker-contracts/fintualSession";
import { raiseConditionOnce, resolveAppMessages } from "./appMessages.js";

export const FINTUAL_LOGIN_CONDITION_KEY = "fintual-login";
const FINTUAL_LOGIN_TITLE = "Fintual needs a sign-in";

/** The condition after one poll: raised when it needed a sign-in, resolved when it read the goals. */
export function settleFintualLoginCondition(outcome: { error: unknown } | "read", dryRun: boolean): void {
  if (outcome === "read") {
    resolveAppMessages(FINTUAL_LOGIN_CONDITION_KEY, dryRun);
  } else if (outcome.error instanceof FintualSignInNeededError) {
    raiseConditionOnce(
      FINTUAL_LOGIN_CONDITION_KEY,
      FINTUAL_LOGIN_TITLE,
      `${outcome.error.message}\nThe goals' values are not read meanwhile, nor the dollar wallet, its positions and Fintual's list of assets. ` +
        `The server sends no password by itself.`,
      // The global sync scheduler is no queue job.
      { jobId: null, dryRun }
    );
  }
}
