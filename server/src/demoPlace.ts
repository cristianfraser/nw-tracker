import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { registerCardLineKindFunction } from "./cardLineKindFunction.js";
import { DEMO_RESET_KEPT_TABLES, restoreInOneGo, withPristineAttached } from "./demoRestore.js";
import { readDemoBuild, readDemoStory, removeDemoStory, writeDemoStory } from "./demoStory.js";

/**
 * Puts the hosted demo's database in place before the server starts (`demoPlaceMain.ts`, render.yaml's
 * start command): `db.ts` opens and migrates the file as soon as it is imported, so this runs in a
 * process of its own, ahead of it.
 *
 * - A database this build generated replaces the disk's, once.
 * - Otherwise the disk's stays, with the visitors' edits taken back while it and its copy still have
 *   one schema. The server then migrates it and saves it as the new copy (`settleDemoPristineAtBoot`),
 *   so the copy never needs migrating.
 *
 * The market syncs' state files (`<db>.sync`, `NW_TRACKER_SYNC_FILES_DIR`) say what the database already
 * holds, so they stay and go with it: lost, three sources sync again after every deploy; kept beside a
 * new database, they would call its older prices settled.
 *
 * Anything else throws and the deploy fails: generating here would take minutes on the small instance.
 */
export function placeDemoDb(buildDb: string, diskDb: string): string {
  const build = readDemoBuild(buildDb);
  const onDisk = readDemoStory(diskDb);
  const syncFiles = `${diskDb}.sync`;
  if (build.generated && build.generated.id !== onDisk?.id) {
    install(buildDb, diskDb);
    fs.rmSync(syncFiles, { recursive: true, force: true });
    fs.mkdirSync(syncFiles);
    writeDemoStory(diskDb, build.generated);
    return `placed the database this build generated (${build.generated.generated_on})`;
  }
  if (!onDisk) throw new Error(`demo: ${diskDb} holds no story and this build generated none; deploy with DEMO_REGENERATE=1`);
  if (onDisk.fingerprint !== build.fingerprint) {
    throw new Error(
      `demo: ${diskDb} tells another story (${onDisk.fingerprint}) than this build's code (${build.fingerprint}); deploy with DEMO_REGENERATE=1`
    );
  }
  return `kept the database of ${onDisk.generated_on}; ${takeBackEdits(diskDb)}`;
}

/** Both the database and its copy come from the build's copy, a whole file with no WAL beside it. */
function install(buildDb: string, diskDb: string): void {
  fs.mkdirSync(path.dirname(diskDb), { recursive: true });
  removeDemoStory(diskDb);
  const next = `${diskDb}.next`;
  fs.copyFileSync(`${buildDb}.pristine`, next);
  // A leftover WAL of the old database would be replayed into the new one.
  for (const suffix of ["-wal", "-shm"]) fs.rmSync(`${diskDb}${suffix}`, { force: true });
  fs.renameSync(next, diskDb);
  fs.copyFileSync(`${buildDb}.pristine`, next);
  fs.renameSync(next, `${diskDb}.pristine`);
  fs.rmSync(`${diskDb}.triage`, { recursive: true, force: true });
  fs.cpSync(`${buildDb}.triage`, `${diskDb}.triage`, { recursive: true });
}

function takeBackEdits(diskDb: string): string {
  const database = new Database(diskDb, { fileMustExist: true });
  try {
    registerCardLineKindFunction(database);
    return withPristineAttached(database, `${diskDb}.pristine`, () => {
      const ids = (schema: "main" | "pristine") =>
        // sql-rows-ok: the demo's disk database and its attached copy
        JSON.stringify(database.prepare(`SELECT id FROM ${schema}.schema_migrations ORDER BY id`).pluck().all());
      // Migrated but not yet saved as the copy: a boot that stopped before it served anyone, so
      // there is no edit in it.
      if (ids("main") !== ids("pristine")) return "already migrated by a boot that did not finish";
      return `${restoreInOneGo(database, DEMO_RESET_KEPT_TABLES)} rows taken back`;
    });
  } finally {
    database.close();
  }
}
