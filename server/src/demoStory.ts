import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parseJsonWith } from "nw-tracker-contracts/formats/json";
import { z } from "zod";

/**
 * Which story the hosted demo's database tells, and when a build must tell it again. The database
 * lives on Render's persistent disk and outlives deploys, which only migrate it; a build cannot see
 * that disk (Render runs it on another machine), so it asks the live demo what is there
 * (`/api/health`) and generates unless everything says the database can stay. A wrong guess may only
 * cost time: `demoPlace.ts` decides at boot from the files. A leaf: nothing here opens a database.
 */

const storySchema = z.object({
  /** One generation (its instant): a build's database is placed on the disk once. */
  id: z.string().min(1),
  /** {@link demoStoryFingerprint} of the code that generated it. */
  fingerprint: z.string().min(1),
  /** The Chile day it was generated: the story's «today». */
  generated_on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
});
export type DemoStory = z.infer<typeof storySchema>;

const buildSchema = z.object({
  /** What this build's code would generate: the disk's database must be this story. */
  fingerprint: z.string().min(1),
  /** The database this build generated, or null when it relies on the disk's. */
  generated: storySchema.nullable(),
});
type DemoBuild = z.infer<typeof buildSchema>;

/** What the live demo says of its database (`demo_story` of `/api/health`); null when it is not on the disk. */
const servedStorySchema = storySchema.extend({ last_migration: z.string().min(1) });
export type ServedDemoStory = z.infer<typeof servedStorySchema>;

/** Beside a database on the disk: the story it tells. Written last, so a half-placed one has none. */
const storyFile = (dbFile: string): string => `${dbFile}.story.json`;
/** Beside the build's database: what the build decided. */
const buildFile = (dbFile: string): string => `${dbFile}.build.json`;

export function readDemoStory(dbFile: string): DemoStory | null {
  const file = storyFile(dbFile);
  return fs.existsSync(file) ? parseJsonWith(storySchema, fs.readFileSync(file, "utf8"), file) : null;
}

export function writeDemoStory(dbFile: string, story: DemoStory): void {
  fs.writeFileSync(`${storyFile(dbFile)}.next`, JSON.stringify(story));
  fs.renameSync(`${storyFile(dbFile)}.next`, storyFile(dbFile));
}

export function removeDemoStory(dbFile: string): void {
  fs.rmSync(storyFile(dbFile), { force: true });
}

export function readDemoBuild(dbFile: string): DemoBuild {
  const file = buildFile(dbFile);
  return parseJsonWith(buildSchema, fs.readFileSync(file, "utf8"), file);
}

export function writeDemoBuild(dbFile: string, build: DemoBuild): void {
  fs.writeFileSync(buildFile(dbFile), JSON.stringify(build));
}

/** The story in a health answer; null when the demo serves none from its disk (or runs older code). */
export function servedDemoStoryOf(healthBody: string): ServedDemoStory | null {
  const health = parseJsonWith(z.object({ demo_story: servedStorySchema.nullish() }), healthBody, "the live demo's /api/health");
  return health.demo_story ?? null;
}

/**
 * The code that writes the story, hashed: the generator's sources and data, and the schema baseline
 * (a squash drops the migrations an older database would need). Code the generator imports from the
 * rest of the server is not in it: a change there that needs stored rows changed needs a migration,
 * as on the home server. Computed by the build only: at runtime compiled twins sit beside the sources.
 */
export function demoStoryFingerprint(serverDir: string, baselineLastMigration: string): string {
  const files = [path.join("scripts", "generate-demo-data.ts")];
  const walk = (rel: string): void => {
    for (const e of fs.readdirSync(path.join(serverDir, rel), { withFileTypes: true })) {
      const child = path.join(rel, e.name);
      if (e.isDirectory()) walk(child);
      else if (!e.name.includes(".test.") && !e.name.endsWith(".js") && !e.name.startsWith(".")) files.push(child);
    }
  };
  walk(path.join("src", "demoData"));
  const hash = createHash("sha256").update(baselineLastMigration);
  for (const f of files.sort()) hash.update(`\0${f}\0`).update(fs.readFileSync(path.join(serverDir, f)));
  return hash.digest("hex").slice(0, 16);
}

/** Why this build must generate the database, or null when the live demo's can stay. */
export function demoRegenerationReason(input: {
  live: ServedDemoStory | null;
  fingerprint: string;
  /** Every migration this code knows, the baseline's last included. */
  knownMigrations: ReadonlySet<string>;
  /** The last day the published market holds. */
  marketThrough: string;
  requested: boolean;
}): string | null {
  const { live } = input;
  if (input.requested) return "asked for (DEMO_REGENERATE)";
  if (!live) return "the live demo states no database on its disk";
  if (live.fingerprint !== input.fingerprint) return "the story's code changed";
  if (!input.knownMigrations.has(live.last_migration)) return `its database is ahead of this code (${live.last_migration})`;
  // The nightly rebuild's reason (demoRebuild.ts): the story's own day has closed and is published. By
  // day the market ends yesterday, so a release keeps last night's story and only migrates it.
  if (input.marketThrough >= live.generated_on) return `its story is of ${live.generated_on} and the market is published through ${input.marketThrough}`;
  return null;
}
