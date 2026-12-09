// Mutation testing spike (on demand, never a gate): do the server's tests bite on its money rules?
//
//   cd <repo root> && npm install --no-save --no-audit --no-fund @stryker-mutator/core @stryker-mutator/vitest-runner
//   cd server && NW_TRACKER_TEST_DB=nw-tracker.test.db ../node_modules/.bin/stryker run --ignoreStatic   (never `npx stryker`: that fetches an unrelated package)
//   (one module: add  --mutate src/rates.ts   ; the base test DB server/data/nw-tracker.test.db must exist)
//
// Stryker is not a saved dependency: `git status` must show no package.json / lockfile change.
// Arrangement: the sandbox is a copy of server/ (Stryker's default `.stryker-tmp/`, node_modules
// resolved by walking up to the repo root's, so `nw-tracker-contracts` resolves). The gitignored base
// test DB is added to the copied files explicitly, so the sandbox does not regenerate it (~1 min);
// each fork still clones it, as in a normal run. Vitest runs the slice in `vitest.stryker.config.ts`.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tracked = execFileSync("git", ["ls-files", "-co", "--exclude-standard", "."], { encoding: "utf8" })
  .split("\n")
  .filter((f) => f !== "" && !f.startsWith(".stryker-tmp/"));

// The test global setup looks for `tsx` in `<sandbox>/../node_modules`; the sandbox is
// `server/.stryker-tmp/sandbox-*`, so point `server/.stryker-tmp/node_modules` at the repo root's.
fs.mkdirSync(".stryker-tmp", { recursive: true });
if (!fs.existsSync(".stryker-tmp/node_modules")) fs.symlinkSync(path.resolve("..", "node_modules"), ".stryker-tmp/node_modules");

/** @type {import("@stryker-mutator/api/core").PartialStrykerOptions} */
export default {
  testRunner: "vitest",
  vitest: { configFile: "vitest.stryker.config.ts" },
  plugins: ["@stryker-mutator/vitest-runner"],
  mutate: [
    "src/movementAmounts.ts",
    "src/rates.ts",
    "src/valueConvert.ts",
    "src/cardValueInUnit.ts",
    // the depto ledger ordering: only the two functions (their line range in deptoDividendosLedger.ts)
    "src/deptoDividendosLedger.ts:149-195",
  ],
  files: [...tracked, "data/nw-tracker.test.db"],
  inPlace: false,
  coverageAnalysis: "perTest",
  concurrency: 4,
  timeoutMS: 60000,
  timeoutFactor: 2,
  cleanTempDir: false, // keeps server/.stryker-tmp/node_modules (the link above); delete server/.stryker-tmp by hand afterwards
  reporters: ["clear-text", "json"],
  jsonReporter: { fileName: path.join(os.tmpdir(), "nw-stryker-reports", "mutation.json") },
};
