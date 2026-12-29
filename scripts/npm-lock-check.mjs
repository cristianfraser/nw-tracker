#!/usr/bin/env node
/**
 * Whether `node_modules` holds what `package-lock.json` states: exits 1 with what to run when it does not.
 *
 *   node scripts/npm-lock-check.mjs [<repo root>]
 *
 * `npm start`, `npm run setup` and `npm run report` run it first, and `scripts/install.sh` to decide on an `npm ci`. It is plain
 * Node because those commands run through `tsx`, one of the packages it looks for: a check of their own could never
 * say that it is missing. The versions are compared, not file times (a checkout rewrites the
 * lock's), so packages left behind by an update are found too. npm writes its own record of what it installed,
 * `node_modules/.package-lock.json`, when an install ends; an optional package may be absent from it (another
 * platform's).
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(process.argv[2] ?? path.join(path.dirname(fileURLToPath(import.meta.url)), ".."));
const packagesOf = (file) => JSON.parse(readFileSync(file, "utf8")).packages;

const installedFile = path.join(root, "node_modules", ".package-lock.json");
if (!existsSync(installedFile)) {
  console.log("The app's packages are not installed, or their install did not end. Fix, in the nw-tracker folder: npm ci");
  process.exit(1);
}
const installed = packagesOf(installedFile);
const behind = Object.entries(packagesOf(path.join(root, "package-lock.json"))).filter(([where, wanted]) => {
  if (!where.includes("node_modules/")) return false;
  const have = installed[where];
  return have === undefined ? !wanted.optional : have.version !== wanted.version;
});
if (behind.length > 0) {
  const some = behind.slice(0, 3).map(([where]) => where.split("node_modules/").at(-1));
  console.log(
    `The app's packages are not the ones package-lock.json states (${some.join(", ")}${behind.length > some.length ? ` and ${behind.length - some.length} more` : ""}). ` +
      "Fix, with npm start stopped, in the nw-tracker folder: npm ci"
  );
  process.exit(1);
}
