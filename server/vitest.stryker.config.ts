import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import { BASE_TEST_DB, TEST_RUN_ID_ENV, testForkCount } from "./src/test/workerTestDb.js";

/**
 * The slice of the server's Vitest setup that Stryker runs per mutant (see `stryker.config.mjs`):
 * the same setup files, per-fork DB clones and mock-file split as `vitest.config.ts`, but only the
 * test files that import one of the mutation targets, so a mutant never waits for the whole suite.
 * On-demand tooling only; no gate or script reads this file.
 */
const configDir = path.dirname(fileURLToPath(import.meta.url));
const TARGET_IMPORT = /\/(movementAmounts|rates|valueConvert|cardValueInUnit|deptoDividendosLedger|movementTransfer)\.js"/;
const MOCK_CALL = /\bvi\.(?:mock|doMock)\(/;

function testFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...testFiles(full));
    else if (entry.name.endsWith(".test.ts")) out.push(full);
  }
  return out;
}

const rel = (f: string) => path.relative(configDir, f).split(path.sep).join("/");
const slice = testFiles(path.join(configDir, "src")).filter((f) => TARGET_IMPORT.test(fs.readFileSync(f, "utf8")));
const isolatedFiles = slice.filter((f) => MOCK_CALL.test(fs.readFileSync(f, "utf8"))).map(rel).sort();
const sharedFiles = slice.map(rel).filter((f) => !isolatedFiles.includes(f)).sort();

const forks = Number(process.env.NW_TRACKER_TEST_FORKS) || testForkCount();

export default defineConfig({
  test: {
    environment: "node",
    projects: [
      { extends: true, test: { name: "shared", include: sharedFiles, poolOptions: { forks: { isolate: false } } } },
      { extends: true, test: { name: "isolated", include: isolatedFiles, poolOptions: { forks: { isolate: true } } } },
    ],
    pool: "forks",
    fileParallelism: forks > 1,
    poolOptions: { forks: { isolate: false, maxForks: forks, minForks: forks } },
    env: {
      NW_TRACKER_TEST_DB: BASE_TEST_DB,
      [TEST_RUN_ID_ENV]: String(process.pid),
      NW_TRACKER_CC_CARDS: path.join(configDir, "src", "test", "ccCardsFixture.json"),
    },
    globalSetup: ["src/vitest.globalSetup.ts"],
    setupFiles: ["src/vitest.workerDb.ts", "src/vitest.setup.ts"],
  },
});
