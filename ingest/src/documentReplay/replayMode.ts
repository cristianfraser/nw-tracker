/**
 * Whether this process belongs to a document replay (`replayMain.ts`): the real steps over the
 * documents an earlier installation kept, with no site to ask. The replay sets the variable for
 * every step it starts; nothing else sets it.
 */
import { parseEnvFlag } from "nw-tracker-contracts";

export const DOCUMENT_REPLAY_ENV = "NW_TRACKER_DOCUMENT_REPLAY";

export function documentReplayOn(env: NodeJS.ProcessEnv = process.env): boolean {
  return parseEnvFlag(DOCUMENT_REPLAY_ENV, env[DOCUMENT_REPLAY_ENV]) ?? false;
}
