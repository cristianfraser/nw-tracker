/**
 * A check that could not run (docs/everything-attention-plan.md §2.3). A check that finds a
 * difference has its own key (`series-identity:<unit>`, `negative-units:<account>`, …); one that
 * throws raised nothing, or was folded into a step failure. Each is now the condition
 * `check-failed:<check>[:<part>]`:
 *
 * - **Raise:** once while none of the key is open ({@link reportCheckFailed}).
 * - **End rule:** the next run of that check (and part) that completes, whatever its verdict
 *   ({@link reportCheckCompleted}).
 *
 * Both never throw: they report from the catch of another failure, and a failed message write is
 * written to stderr instead.
 */
import { raiseConditionOnceLogged, resolveAppMessagesLogged } from "./appMessages.js";
import { storeConditionError } from "./runtimeErrors.js";

export type CheckName = "series-identity" | "pl-identity" | "cache-canary" | "ledger-integrity";

const CHECK_LABELS: Record<CheckName, string> = {
  "series-identity": "Net-worth chart identity",
  "pl-identity": "Daily and monthly P/L identity",
  "cache-canary": "Cache canary",
  "ledger-integrity": "Ledger integrity",
};

/** The condition a check that could not run reports; `part` names a unit or a section. */
export function checkFailedConditionKey(check: CheckName, part: string | null = null): string {
  return part == null ? `check-failed:${check}` : `check-failed:${check}:${part}`;
}

/** The notification title of {@link checkFailedConditionKey}. */
export function checkFailedTitle(check: CheckName, part: string | null = null): string {
  return `Check could not run: ${CHECK_LABELS[check]}${part == null ? "" : ` (${part})`}`;
}

/** The check threw: raise its condition unless one is open. `dryRun`: nothing is written. */
export function reportCheckFailed(check: CheckName, part: string | null, err: unknown, opts: { dryRun?: boolean } = {}): void {
  const message = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  if (!opts.dryRun) storeConditionError(checkFailedConditionKey(check, part), err);
  raiseConditionOnceLogged(
    `check-failed:${check}`,
    checkFailedConditionKey(check, part),
    checkFailedTitle(check, part),
    `${CHECK_LABELS[check]}${part == null ? "" : ` (${part})`} could not run: ${message}\n` +
      `It runs again on its own schedule; this notification stays open until a run of it completes, whatever it finds.`,
    { dryRun: opts.dryRun }
  );
}

/** The check ran to the end (whatever it found): its «could not run» condition ends. */
export function reportCheckCompleted(check: CheckName, part: string | null, opts: { dryRun?: boolean } = {}): void {
  resolveAppMessagesLogged(`check-failed:${check}`, checkFailedConditionKey(check, part), opts.dryRun ?? false);
}
