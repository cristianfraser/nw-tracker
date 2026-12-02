import { parseEnvFlag } from "nw-tracker-contracts";

/**
 * The switch the service's environment sets for every run (the installed LaunchAgent plist):
 * a dry run. Read by the one flag rule (`parseEnvFlag`: `1/true/yes` on, `0/false/no` off, unset
 * off; anything else throws naming the variable), once, when the service starts — a mistyped gate
 * stops the service instead of silently changing every run.
 */
export const RUN_GATE_VARS = {
  dryRun: "INGEST_RUN_DRY",
} as const;

export type RunGates = Record<keyof typeof RUN_GATE_VARS, boolean>;

export function readRunGates(env: NodeJS.ProcessEnv = process.env): RunGates {
  const gates = {} as RunGates;
  for (const [gate, name] of Object.entries(RUN_GATE_VARS) as [keyof RunGates, string][]) {
    gates[gate] = parseEnvFlag(name, env[name]) ?? false;
  }
  return gates;
}
