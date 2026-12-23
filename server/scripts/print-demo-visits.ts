import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { demoVisitTables } from "./lib/demoVisitReport.js";

/**
 * Prints the hosted demo's anonymous visit analytics and its usage log (lib/demoVisitReport.ts says
 * who is counted) — admin tooling, meant for the Render shell (`npm run demo:visits` from the repo
 * root). The demo refuses `/api/usage/report` (it is public), so this is where its usage is read.
 * Read-only: never creates or migrates anything, and does not boot the app (no db.ts import).
 *
 * Render's shell starts with a newer Node than the app's, which better-sqlite3 is not built for, and
 * the script then exits 1 without a word. Put the app's first:
 * `export PATH=/opt/render/project/nodes/node-$(cat .nvmrc)/bin:$PATH`
 *
 * Reads `DEMO_ANALYTICS_DB` (the persistent-disk SQLite file on the hosted demo, see
 * server/src/demoAnalytics.ts); unset → the local rehearsal file under server/data/.
 */

const here = dirname(fileURLToPath(import.meta.url));
const dbPath = process.env.DEMO_ANALYTICS_DB?.trim() || resolve(here, "../data/demo-analytics.db");

const db = new Database(dbPath, { readonly: true, fileMustExist: true });
console.log(`demo analytics — ${dbPath}`);
for (const { title, rows } of demoVisitTables(db)) {
  console.log(`\n${title}`);
  console.table(rows);
}
