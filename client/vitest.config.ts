import { defineConfig } from "vitest/config";

/**
 * The files of one fork share its process and loaded modules (`isolate: false`): each file used to
 * pay a fresh process and module load, which was most of the suite's time. No test file here calls
 * `vi.mock` / `vi.doMock` (a mock would reach the next file of the fork); `src/vitest.fileReset.ts`
 * puts back what a file may leave behind (env, fetch, timers, spies, stubs). Files run in a random
 * order, so a file that depends on another's leftovers fails instead of passing by accident; the
 * seed is printed at the top of the run (reproduce with `--sequence.seed=<seed>`).
 */
export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
    setupFiles: ["src/vitest.fastCheck.ts", "src/vitest.fileReset.ts"],
    pool: "forks",
    poolOptions: { forks: { isolate: false } },
    sequence: { shuffle: { files: true, tests: false } },
  },
});
