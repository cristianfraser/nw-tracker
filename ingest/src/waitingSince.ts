import { writeFileAtomic } from "./paths.js";
import { pendingPastLimit, PENDING_LIMIT_DAYS } from "./pendingLimit.js";
import { readJsonStateFile } from "./stateFile.js";

/**
 * What a step's documents wait for, each since the first run that found it waiting (`{ "<what>": "<instant>" }` in
 * `file`). `waiting` names each and why; the reason may change while it waits. One that no longer waits is forgotten.
 * Returns, as lines, those past the limit: they fail the step on
 * every run until what they wait for arrives.
 */
export function settleWaiting(file: string, waiting: ReadonlyMap<string, string>, now = new Date()): string[] {
  const before = readJsonStateFile(file) ?? {};
  const since: Record<string, string> = {};
  for (const what of waiting.keys()) {
    const at = before[what];
    if (at !== undefined && typeof at !== "string") throw new Error(`${file}: «${what}» has no instant — fix or delete it`);
    since[what] = at ?? now.toISOString();
  }
  if (Object.keys(before).length > 0 || waiting.size > 0) writeFileAtomic(file, `${JSON.stringify(since, null, 2)}\n`);
  return Object.entries(since)
    .filter(([, at]) => pendingPastLimit(at, now))
    .map(([what, at]) => `${what} — ${waiting.get(what)!}; waiting since ${at.slice(0, 10)}, over ${PENDING_LIMIT_DAYS} days`);
}
