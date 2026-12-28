import { PENDING_LIMIT_DAYS } from "nw-tracker-contracts";

export { PENDING_LIMIT_DAYS };

/** Whether what has waited since `since` (ISO instant) has waited longer than the limit at `now`. */
export function pendingPastLimit(since: string, now: Date): boolean {
  const at = Date.parse(since);
  if (Number.isNaN(at)) throw new Error(`pending since «${since}»: not an instant`);
  return at < now.getTime() - PENDING_LIMIT_DAYS * 86_400_000;
}
