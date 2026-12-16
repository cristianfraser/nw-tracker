#!/usr/bin/env node
// The key of the server's base test database (`server/data/nw-tracker.test.db`): a hash of every
// input that decides what `server/src/vitest.globalSetup.ts` builds. scripts/deploy-gate.sh keeps
// the database between gate runs while the key is unchanged and builds it anew when it moves.
//
//   node scripts/test-db-key.mjs [<checkout>]     (default: the current directory)
//
// The inputs:
// - every source file the generator (`server/scripts/generate-demo-data.ts`) and the migration
//   runner (`server/src/db.ts`) import, followed through the whole import graph by esbuild
//   (contracts included; other packages are covered by the lockfile);
// - every tracked file under server/ that is not TypeScript or Markdown: the migrations, CSV and
//   JSON the generator or the runner read from disk;
// - package-lock.json, the Node version;
// - today's date in Chile: the Vitest person is generated up to its generation day, so the
//   database is rebuilt at least once a day, as a gate that rebuilt every run always had it.
//
// An import esbuild cannot follow (a computed path) fails the key: a guess would reuse a stale
// database.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const root = path.resolve(process.argv[2] ?? ".");
const require = createRequire(path.join(root, "package.json"));
const esbuild = require("esbuild");

const ENTRIES = ["server/scripts/generate-demo-data.ts", "server/src/db.ts"];

const keepWorkspacePackages = {
  name: "external-packages",
  setup(build) {
    build.onResolve({ filter: /^[^./]/ }, (args) =>
      args.path.startsWith("nw-tracker-contracts") ? undefined : { path: args.path, external: true },
    );
  },
};

const result = await esbuild.build({
  absWorkingDir: root,
  entryPoints: ENTRIES,
  bundle: true,
  platform: "node",
  format: "esm",
  plugins: [keepWorkspacePackages],
  write: false,
  metafile: true,
  outdir: path.join(root, ".test-db-key-out"),
  logLevel: "silent",
});
const unfollowed = result.warnings.filter((w) => /import|require/i.test(w.text));
if (unfollowed.length > 0) {
  throw new Error(`test-db-key: esbuild could not follow: ${unfollowed.map((w) => `${w.location?.file}: ${w.text}`).join("; ")}`);
}

const sources = Object.keys(result.metafile.inputs).filter((f) => !f.includes("node_modules/"));
const tracked = execFileSync("git", ["-C", root, "ls-files", "server"], { encoding: "utf8" })
  .split("\n")
  .filter((f) => f && !/\.(ts|tsx|md)$/.test(f));
const files = [...new Set([...sources, ...tracked, "package-lock.json"])].sort();

const hash = createHash("sha256");
for (const f of files) {
  hash.update(f);
  hash.update("\0");
  hash.update(readFileSync(path.join(root, f)));
  hash.update("\0");
}
const chileDay = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Santiago" }).format(new Date());
hash.update(`node ${process.version}\0day ${chileDay}`);
process.stdout.write(`${hash.digest("hex").slice(0, 16)} ${chileDay} ${files.length} files\n`);
