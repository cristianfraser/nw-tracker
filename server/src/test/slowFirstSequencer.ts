import { BaseSequencer, type TestSpecification } from "vitest/node";

/**
 * File order for the server suite: random, except that the slowest files start first.
 *
 * Files run in a random order so a file that depends on another's leftovers fails instead of
 * passing by accident (vitest.config.ts). But a file that takes a tenth of a fork's run, drawn
 * near the end, runs alone while the other forks sit idle: on the home server's four forks the
 * parity files (30+ s each there) drawn late kept the run going ~45 s past its even share.
 *
 * So the files Vitest's own result cache (`node_modules/.vite/vitest/…/results.json`, written by
 * every run) measured at `SLOW_SHARE` or more of the cached total go first, longest first; every
 * other file, and any file the cache does not know (new, or a fresh install), follows in the
 * seeded random order. The price: the slow files always open their fork, so a leftover they would
 * trip over is only found by the files after them. A new slow file joins the front after its first
 * run, with no list to keep.
 *
 * The `isolated` project's files come before all of that: Vitest ends a shared fork, with the modules
 * it has loaded, whenever the next file in line is not one it can run, so an isolated file among the
 * shared ones costs a reload.
 *
 * The seed is printed, and `--sequence.seed=<n>` replays an order (as with Vitest's own random
 * sequencer, which this replaces).
 */
const SLOW_SHARE = 0.02;

/** Mulberry32: a small seeded generator, so one seed gives one order on every machine. */
function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function seededShuffle<T>(items: readonly T[], seed: number): T[] {
  const out = [...items];
  const random = seededRandom(seed);
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    const a = out[i];
    const b = out[j];
    if (a === undefined || b === undefined) throw new Error(`seededShuffle: index ${i} or ${j} out of range`);
    out[i] = b;
    out[j] = a;
  }
  return out;
}

export default class SlowFirstSequencer extends BaseSequencer {
  override async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    const seed = this.ctx.config.sequence.seed ?? Date.now();
    console.info(`[sequencer] seed ${seed} (replay with --sequence.seed=${seed}); slowest files first`);
    const cache = this.ctx.cache;
    const root = this.ctx.config.root;
    const durationOf = (spec: TestSpecification): number | null => {
      const relativePath = spec.moduleId.startsWith(`${root}/`) ? spec.moduleId.slice(root.length + 1) : spec.moduleId;
      const state = cache.getFileTestResults(`${spec.project.name}:${relativePath}`);
      return state && !state.failed ? state.duration : null;
    };
    const durations = new Map(files.map((spec) => [spec, durationOf(spec)]));
    const total = [...durations.values()].reduce<number>((sum, d) => sum + (d ?? 0), 0);
    const isSlow = (spec: TestSpecification) => total > 0 && (durations.get(spec) ?? 0) >= SLOW_SHARE * total;
    const slow = files.filter(isSlow).sort((a, b) => (durations.get(b) ?? 0) - (durations.get(a) ?? 0));
    const ordered = [...slow, ...seededShuffle(files.filter((spec) => !isSlow(spec)), seed)];
    const isIsolated = (spec: TestSpecification) => spec.project.config.isolate;
    return [...ordered.filter(isIsolated), ...ordered.filter((spec) => !isIsolated(spec))];
  }
}
