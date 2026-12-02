import { parseEnvFlag } from "nw-tracker-contracts";

/**
 * The switches the service's environment sets for every run (the installed LaunchAgent plist):
 * a dry run, which steps may write, and how the steps of a run overlap. Read by the one flag rule
 * (`parseEnvFlag`: `1/true/yes` on, `0/false/no` off, unset = the gate's default; anything else
 * throws naming the variable), once, when the service starts — a mistyped gate stops the service
 * instead of making every run report-only.
 */
export const RUN_GATE_VARS = {
  dryRun: "INGEST_RUN_DRY",
  fintualApply: "NW_TRACKER_FINTUAL_APPLY",
  racionalApply: "NW_TRACKER_RACIONAL_APPLY",
  statementJsonApply: "NW_TRACKER_STATEMENT_JSON_APPLY",
  afpUnoApply: "NW_TRACKER_AFP_UNO_APPLY",
  afcApply: "NW_TRACKER_AFC_APPLY",
  /** The polls' lanes run at the same time (`lanes.ts`); off: one after another, in declared order. */
  parallelLanes: "NW_TRACKER_PARALLEL_LANES",
  /** The browser sessions (Santander, Lider BCI, the portals) may overlap; off: one browser window at a time. */
  parallelBankSessions: "NW_TRACKER_PARALLEL_BANK_SESSIONS",
} as const;

export type RunGates = Record<keyof typeof RUN_GATE_VARS, boolean>;

/** A gate on when unset. Every other gate is off when unset. */
const DEFAULT_ON: ReadonlySet<keyof RunGates> = new Set(["parallelLanes"]);

export function readRunGates(env: NodeJS.ProcessEnv = process.env): RunGates {
  const gates = {} as RunGates;
  for (const [gate, name] of Object.entries(RUN_GATE_VARS) as [keyof RunGates, string][]) {
    gates[gate] = parseEnvFlag(name, env[name]) ?? DEFAULT_ON.has(gate);
  }
  return gates;
}
