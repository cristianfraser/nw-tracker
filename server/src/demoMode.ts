import { demoTriageDir } from "./demoData/demoTriageDir.js";
import { writeDemoFixReviews } from "./demoData/fixReviews.js";
import { db } from "./db.js";
import { loadDemoRealMarket } from "./demoData/demoRealMarket.js";
import { generateDemoDb } from "./demoData/generate.js";
import { demoMarketSpec } from "./demoData/market.js";
import { DEMO_PERSON } from "./demoData/person.js";
import { readDemoStory, type ServedDemoStory } from "./demoStory.js";
import { demoPristineDbPath, ensureDemoPristineCopy, saveDemoPristineCopy } from "./demoWritable.js";
import { liveEnvText } from "./config.js";

/**
 * Hosted recruiter-demo mode (`DEMO_MODE=1`): the server owns a dedicated synthetic
 * SQLite file. On Render it lives on the persistent disk and outlives deploys, which migrate it;
 * a build generates it again only when it must (`demoStory.ts`), and it is in place before the server
 * starts (`demoPlace.ts`). The boot generates only when it finds the DB empty (a local
 * rehearsal). Local personal mode never sets this flag. The demo's flag defaults
 * (market syncs on while someone browses, backups off, the usage log in its own file) and the
 * sources it never runs are the deployment profile's (`config.ts`).
 */
export { demoModeEnabled } from "./demoModeFlag.js";
import { demoModeEnabled } from "./demoModeFlag.js";

/**
 * Call once at boot, after `loadRootDotenv()` and before the schedulers start.
 * Requires `NW_TRACKER_TEST_DB` so demo mode can never open (or generate into) the real
 * `nw-tracker.db`; `generateDemoDb` additionally refuses any DB that already has accounts.
 * An empty DB is filled with real market history first (`loadDemoRealMarket`, which retries
 * each source for ~10 minutes and then throws, failing the boot).
 */
export async function bootstrapDemoModeIfEnabled(): Promise<void> {
  if (!demoModeEnabled()) return;
  if (!liveEnvText("NW_TRACKER_TEST_DB")) {
    throw new Error(
      "DEMO_MODE=1 requires NW_TRACKER_TEST_DB to point at a dedicated demo DB file " +
        "(refusing to run demo mode against the real nw-tracker.db)."
    );
  }
  // The demo's triage folder is its own, beside its database: its shadow record is served from there.
  process.env.NW_CONDITION_TRIAGE_DIR ??= demoTriageDir();
  const accounts = (db.prepare(`SELECT COUNT(*) AS c FROM accounts`).get() as { c: number }).c;
  if (accounts > 0) {
    console.log(`demo mode: DB already populated (${accounts} accounts) — skipping generation`);
    if (!readDemoStory(demoDbFile())) ensureDemoPristineCopy();
    return;
  }
  const market = await loadDemoRealMarket(demoMarketSpec());
  console.log(
    `demo mode: real market ${market.from} → ${market.through} — ` +
      Object.entries(market.equities).map(([t, n]) => `${t} ${n}`).join(", ") +
      `; fx ${market.fx}; BCentral usd ${market.bcentral.usd} uf ${market.bcentral.uf}; AFP official values ${market.afp_official}`
  );
  const r = generateDemoDb({ person: DEMO_PERSON, market: "real" });
  await writeDemoFixReviews();
  console.log(
    `demo mode: generated the demo DB — ${r.movements} movements, ${r.cartolas} cartolas, ` +
      `${r.statements} card statements, net worth US$${r.netWorthUsd}`
  );
  ensureDemoPristineCopy();
}

const demoDbFile = (): string => demoPristineDbPath().slice(0, -".pristine".length);

let served: ServedDemoStory | null = null;

/** The database on the persistent disk this process serves (`/api/health`); null anywhere else. */
export function servedDemoStory(): ServedDemoStory | null {
  return served;
}

/**
 * Boot, after every step that writes the database and before the first request: a database placed on
 * the disk (`demoPlace.ts`) holds no visitor's edit yet, so as migrated and seeded by this code it is
 * the state to restore to. Without this a restore would take the migrations and seeds back.
 */
export function settleDemoPristineAtBoot(): void {
  if (!demoModeEnabled()) return;
  const story = readDemoStory(demoDbFile());
  if (!story) return;
  saveDemoPristineCopy();
  const last = db.prepare(`SELECT MAX(id) FROM schema_migrations`).pluck().get() as string;
  served = { ...story, last_migration: last };
  console.log(`demo mode: serving the story of ${story.generated_on} from the disk, migrated to ${last}`);
}
