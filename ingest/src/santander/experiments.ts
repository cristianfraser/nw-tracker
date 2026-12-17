import { parseEnvFlag } from "nw-tracker-contracts";
import type { FieldTyping } from "./login.js";
import type { BrowserEngine } from "../browser.js";

/**
 * Two login experiments, each off unless its variable is set in the ingest service's environment
 * (the installed LaunchAgent plist), read with the one flag rule (`parseEnvFlag`: a mistyped value
 * fails the run naming the variable). Both aim at the sessions the bank turns away right after the
 * clave is sent (the panel and the two-step page alike, 2026-12): run a week with one on and compare
 * the bounces in the run log, which names the mode at launch and at login.
 */
export const SANTANDER_EXPERIMENT_VARS = {
  /** Type the RUT and clave key by key with human pauses instead of setting each value at once. */
  keystrokes: "SANTANDER_LOGIN_KEYSTROKES",
  /** Drive Chrome through patchright-core (a Playwright fork without the CDP traces that flag automation). */
  patchright: "SANTANDER_BROWSER_PATCHRIGHT",
} as const;

export type SantanderExperiments = { typing: FieldTyping; engine: BrowserEngine };

export function readSantanderExperiments(env: NodeJS.ProcessEnv = process.env): SantanderExperiments {
  const keystrokes = parseEnvFlag(SANTANDER_EXPERIMENT_VARS.keystrokes, env[SANTANDER_EXPERIMENT_VARS.keystrokes]) ?? false;
  const patchright = parseEnvFlag(SANTANDER_EXPERIMENT_VARS.patchright, env[SANTANDER_EXPERIMENT_VARS.patchright]) ?? false;
  return { typing: keystrokes ? "keystrokes" : "fill", engine: patchright ? "patchright" : "playwright" };
}
