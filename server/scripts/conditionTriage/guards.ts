/**
 * The worker's refusals (docs/condition-triage-plan.md §1.3, §1.7), each checked before anything
 * opens a database: the checkout holds no personal file, a database the worker opens is a copy in
 * the triage's work folder (never the live one), and the work copy knows every migration this
 * checkout has (the code reading it must not migrate it, nor misread an older schema).
 */
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";

/** Personal files a triage checkout must not hold: the worker refuses to start beside them. */
const PERSONAL_PATHS = ["cfraser", ".env", "PARSERS.md"];

export function assertNoPersonalFiles(repoRoot: string): void {
  const found = PERSONAL_PATHS.filter((p) => fs.existsSync(path.join(repoRoot, p)));
  if (found.length > 0) {
    throw new Error(`condition triage: refusing to run in a checkout holding ${found.join(", ")} (${repoRoot}); run it from the triage worktree`);
  }
}

/** `file`, resolved, when it is a database inside `<triage dir>/work/` and not the live one; else throws. */
export function assertWorkDatabase(file: string, triageDir: string, liveDb: string): string {
  if (!fs.existsSync(file)) throw new Error(`condition triage: ${file} does not exist`);
  const real = fs.realpathSync(file);
  const work = fs.realpathSync(path.join(triageDir, "work"));
  if (path.dirname(real) !== work) throw new Error(`condition triage: ${real} is not in the triage's work folder ${work}`);
  if (fs.existsSync(liveDb) && fs.realpathSync(liveDb) === real) throw new Error(`condition triage: ${real} is the live database`);
  if (path.basename(real) === "nw-tracker.db") throw new Error(`condition triage: ${real} is named as the live database`);
  return real;
}

/** The migrations of `migrationsDir` the database at `file` has not recorded (read-only open). */
export function unrecordedMigrations(file: string, migrationsDir: string): string[] {
  const files = fs.readdirSync(migrationsDir).filter((f) => f.endsWith(".sql"));
  const dbi = new Database(file, { readonly: true, fileMustExist: true });
  try {
    const have = new Set((dbi.prepare(`SELECT id FROM schema_migrations`).all() as { id: string }[]).map((r) => r.id));
    return files.filter((f) => !have.has(f)).sort();
  } finally {
    dbi.close();
  }
}
