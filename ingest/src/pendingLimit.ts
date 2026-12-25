/**
 * How long anything may wait for an answer before the wait itself is a failure: a pending mail
 * (`email/mailCursor.ts`) and a cartola waiting for evidence (`santander/cartolaPending.ts`). Past it,
 * the step that sends it fails on every run, naming it, until it is settled.
 */
export const PENDING_LIMIT_DAYS = 45;

/** Whether what has waited since `since` (ISO instant) has waited longer than the limit at `now`. */
export function pendingPastLimit(since: string, now: Date): boolean {
  const at = Date.parse(since);
  if (Number.isNaN(at)) throw new Error(`pending since «${since}»: not an instant`);
  return at < now.getTime() - PENDING_LIMIT_DAYS * 86_400_000;
}
