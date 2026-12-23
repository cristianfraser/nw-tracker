/**
 * The hosted demo's build step for its database (render.yaml): generate it only when the one on the
 * live demo's disk cannot stay (`demoRegenerationReason`, src/demoStory.ts), and leave beside
 * NW_TRACKER_TEST_DB what the boot needs: `.build.json`, and when generated `.pristine` and `.triage`.
 *
 *   NW_TRACKER_TEST_DB=nw-tracker.demo.db npx tsx scripts/build-demo-db.ts --live=https://<the demo>
 *
 * `DEMO_REGENERATE=1` (the service's Environment tab, removed again after the deploy) generates whatever the live demo says.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnvFlag } from "nw-tracker-contracts/formats/flags";
import { chileCalendarTodayYmd } from "../src/chileDate.js";
import { readPublishedDemoMarketThrough } from "../src/demoMarketRelease.js";
import { demoRegenerationReason, demoStoryFingerprint, servedDemoStoryOf, writeDemoBuild, type ServedDemoStory } from "../src/demoStory.js";
import { SCHEMA_BASELINE_LAST_MIGRATION } from "../src/schemaBaseline.js";

const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dbName = process.env.NW_TRACKER_TEST_DB?.trim();
if (!dbName) throw new Error("set NW_TRACKER_TEST_DB to the build's demo database");
const dbFile = path.resolve(serverDir, "data", dbName);
const live = process.argv.find((a) => a.startsWith("--live="))?.slice("--live=".length);
if (!live) throw new Error("--live=<the demo's address> is required");

/** A demo that does not answer (restarting, busy) is asked again; one that never does is regenerated. */
async function readLiveStory(url: string): Promise<ServedDemoStory | null> {
  for (let attempt = 1; attempt <= 4; attempt++) {
    if (attempt > 1) await new Promise((r) => setTimeout(r, 10_000));
    try {
      const res = await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(15_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return servedDemoStoryOf(await res.text());
    } catch (e) {
      console.log(`demo build: ${url} did not say what it serves (${e instanceof Error ? e.message : String(e)})`);
    }
  }
  return null;
}

const fingerprint = demoStoryFingerprint(serverDir, SCHEMA_BASELINE_LAST_MIGRATION);
const requested = parseEnvFlag("DEMO_REGENERATE", process.env.DEMO_REGENERATE) === true;
const today = chileCalendarTodayYmd();
const reason = demoRegenerationReason({
  live: requested ? null : await readLiveStory(live),
  fingerprint,
  knownMigrations: new Set([
    SCHEMA_BASELINE_LAST_MIGRATION,
    ...fs.readdirSync(path.join(serverDir, "migrations")).filter((f) => f.endsWith(".sql")),
  ]),
  marketThrough: await readPublishedDemoMarketThrough(),
  requested,
});

for (const suffix of ["", "-wal", "-shm", ".pristine", ".triage", ".pretax", ".build.json"]) {
  fs.rmSync(`${dbFile}${suffix}`, { recursive: true, force: true });
}
if (reason == null) {
  console.log(`demo build: the live demo's database stays (story ${fingerprint}); this deploy only migrates it`);
  writeDemoBuild(dbFile, { fingerprint, generated: null });
} else {
  console.log(`demo build: generating the database — ${reason}`);
  execFileSync("npm", ["run", "demo:generate"], { cwd: serverDir, stdio: "inherit", env: { ...process.env, NW_TRACKER_TEST_DB: dbFile } });
  writeDemoBuild(dbFile, { fingerprint, generated: { id: new Date().toISOString(), fingerprint, generated_on: today } });
}
