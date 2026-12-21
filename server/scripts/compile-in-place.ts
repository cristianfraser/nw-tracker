/**
 * Compile the server and the contracts to plain JavaScript in place, for the hosted demo's start
 * (render.yaml): each `src/**\/x.ts` gets an `x.js` beside it, transpiled by esbuild the way tsx
 * does at load (one file at a time, imports used only as types dropped), so the demo starts with
 * `node --conditions=nw-compiled src/index.js` and no tsx loader. Under tsx the boot spent ~15 s
 * transforming ~1 000 files on the half CPU and kept an esbuild service process (18 MB) alive for
 * the life of the instance (Render, 2026-12-20).
 *
 * Beside, not in a `dist/` tree: modules find their files relative to themselves
 * (`../migrations`, `../data`, `./sessionsSeed.json`, the contracts' `../data/*.json`), so the
 * output must sit at the source's depth. The contracts' `nw-compiled` export condition points their
 * entries at the `.js` twins (server/contracts/package.json); everything else resolves them as
 * TypeScript, as before.
 *
 * Only for a throwaway checkout (Render's build) or a local rehearsal followed by `--clean`: tsx
 * still prefers the `.ts` of a TypeScript importer, but nothing else should see the twins
 * (gitignored, but ESLint, knip and editors would).
 *
 *   npx tsx scripts/compile-in-place.ts --throwaway   (Render's build, or a rehearsal; refuses without it)
 *   npx tsx scripts/compile-in-place.ts --clean       (delete every twin this script writes)
 */
import { build } from "esbuild";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ROOTS = [path.join(serverDir, "src"), path.join(serverDir, "contracts", "src")];

/** Test code never runs in the demo; leaving it out keeps the build short. */
function isRuntimeSource(file: string): boolean {
  if (!file.endsWith(".ts") || file.endsWith(".d.ts")) return false;
  const base = path.basename(file);
  if (base.includes(".test.") || base.startsWith("vitest.")) return false;
  return !file.split(path.sep).includes("test");
}

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

function twinOf(tsFile: string): string {
  return tsFile.slice(0, -".ts".length) + ".js";
}

function clean(): number {
  let removed = 0;
  for (const root of ROOTS) {
    for (const file of walk(root)) {
      if (file.endsWith(".ts") && !file.endsWith(".d.ts") && fs.existsSync(twinOf(file))) {
        fs.rmSync(twinOf(file));
        removed += 1;
      }
    }
  }
  return removed;
}

async function compile(): Promise<number> {
  let compiled = 0;
  for (const root of ROOTS) {
    const entryPoints = walk(root).filter(isRuntimeSource);
    await build({
      entryPoints,
      outbase: root,
      outdir: root,
      bundle: false,
      platform: "node",
      format: "esm",
      target: `node${process.versions.node.split(".")[0]}`,
      logLevel: "warning",
    });
    compiled += entryPoints.length;
  }
  return compiled;
}

const args = process.argv.slice(2);
if (args.includes("--clean")) {
  console.log(`compile-in-place: removed ${clean()} compiled file(s)`);
} else {
  if (!args.includes("--throwaway")) {
    throw new Error("compile-in-place writes a .js beside every server source: pass --throwaway in a checkout you will discard or --clean afterwards");
  }
  const t0 = Date.now();
  // A build that finds twins from an earlier one (a kept checkout) starts from none: no .js is
  // tracked under the roots, so every one there is this script's.
  const stale = clean();
  if (stale > 0) console.log(`compile-in-place: removed ${stale} twin(s) of an earlier build`);
  const n = await compile();
  console.log(`compile-in-place: ${n} file(s) in ${Date.now() - t0} ms`);
}
