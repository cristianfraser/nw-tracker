import fc from "fast-check";

// One deterministic fast-check configuration for the client's property tests: the suite is a
// deploy gate, so a run must never fail by chance. A fixed seed replays the same cases every run.
//   NW_FC_SEED=<integer>   another fixed seed; `random` draws a fresh one (printed, to replay it)
//   NW_FC_RUNS=<integer>   cases per property (default 200)
const DEFAULT_SEED = 20261209;
const DEFAULT_RUNS = 200;

function readIntegerEnv(name: string, text: string): number {
  if (!/^-?\d+$/.test(text)) throw new Error(`${name} must be an integer, got «${text}»`);
  const n = Number(text);
  if (!Number.isSafeInteger(n)) throw new Error(`${name} is out of range: «${text}»`);
  return n;
}

function configuredSeed(): number {
  const text = process.env.NW_FC_SEED;
  if (text === undefined || text === "") return DEFAULT_SEED;
  if (text === "random") {
    const seed = Math.floor(Math.random() * 2 ** 31);
    console.info(`[fast-check] NW_FC_SEED=random drew seed ${seed} (replay with NW_FC_SEED=${seed})`);
    return seed;
  }
  return readIntegerEnv("NW_FC_SEED", text);
}

function configuredRuns(): number {
  const text = process.env.NW_FC_RUNS;
  if (text === undefined || text === "") return DEFAULT_RUNS;
  const runs = readIntegerEnv("NW_FC_RUNS", text);
  if (runs < 1) throw new Error(`NW_FC_RUNS must be at least 1, got «${text}»`);
  return runs;
}

fc.configureGlobal({ seed: configuredSeed(), numRuns: configuredRuns() });
