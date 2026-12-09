/**
 * Vitest setup: every fast-check property of this workspace runs with a fixed seed, so a green
 * suite stays green (the suite is a deploy gate: a random failure must never block a deploy).
 * `NW_FC_SEED` = an integer, or `random` for a fresh seed (printed, to replay a failure);
 * `NW_FC_RUNS` = runs per property (default 200). Any other value throws.
 */
import fc from "fast-check";

const FIXED_SEED = 20261209;
const DEFAULT_RUNS = 200;

function envInteger(name: string, raw: string): number {
  if (!/^-?\d+$/.test(raw)) throw new Error(`${name} must be an integer, got ${JSON.stringify(raw)}`);
  const n = Number(raw);
  if (!Number.isSafeInteger(n)) throw new Error(`${name} must be a safe integer, got ${JSON.stringify(raw)}`);
  return n;
}

function seedFromEnv(raw: string | undefined): number {
  if (raw === undefined || raw === "") return FIXED_SEED;
  if (raw === "random") {
    const seed = Math.floor(Math.random() * 2 ** 31);
    console.log(`[fast-check] NW_FC_SEED=random -> seed ${seed} (replay with NW_FC_SEED=${seed})`);
    return seed;
  }
  return envInteger("NW_FC_SEED", raw);
}

function runsFromEnv(raw: string | undefined): number {
  if (raw === undefined || raw === "") return DEFAULT_RUNS;
  const runs = envInteger("NW_FC_RUNS", raw);
  if (runs < 1) throw new Error(`NW_FC_RUNS must be at least 1, got ${runs}`);
  return runs;
}

fc.configureGlobal({ seed: seedFromEnv(process.env.NW_FC_SEED), numRuns: runsFromEnv(process.env.NW_FC_RUNS) });
