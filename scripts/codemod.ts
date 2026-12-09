/**
 * The one entry point for repo-wide TypeScript edits (docs/verification-layers-plan.md W3.5).
 *
 *   npm run codemod -- <workspace> <transform> [--write] [-- <transform args…>]
 *
 * `<workspace>` is `server`, `client`, `ingest` or `server/contracts` (its `tsconfig.json` is the
 * project, so the transform sees types); `<transform>` is a file in `scripts/codemods/` (its name,
 * with or without `.ts`) whose default export is `(project, args) => void | Promise<void>`: it
 * edits source files through ts-morph and returns. Without `--write` nothing is saved and the files
 * that would change are listed; with it they are saved as edited (no formatter runs: a transform
 * replaces the smallest node it can so the surrounding text stays as written).
 *
 * A transform is a tool for one change. Keep one in `scripts/codemods/` only while its change is
 * still being spread; the diff it produced is reviewed like any other.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Project } from "ts-morph";

/** @public the type a transform file imports for its default export */
export type Codemod = (project: Project, args: string[]) => void | Promise<void>;

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WORKSPACES = ["server", "client", "ingest", "server/contracts"];

const argv = process.argv.slice(2);
const split = argv.indexOf("--");
const own = split === -1 ? argv : argv.slice(0, split);
const transformArgs = split === -1 ? [] : argv.slice(split + 1);
const write = own.includes("--write");
const [workspace, transformName, ...rest] = own.filter((a) => a !== "--write");
if (!workspace || !transformName || rest.length > 0) {
  throw new Error("usage: npm run codemod -- <workspace> <transform> [--write] [-- <transform args…>]");
}
if (!WORKSPACES.includes(workspace)) throw new Error(`codemod: unknown workspace «${workspace}» (one of ${WORKSPACES.join(", ")})`);
const transformPath = path.join(root, "scripts", "codemods", transformName.endsWith(".ts") ? transformName : `${transformName}.ts`);
if (!fs.existsSync(transformPath)) throw new Error(`codemod: no transform at ${path.relative(root, transformPath)}`);

const mod = (await import(pathToFileURL(transformPath).href)) as { default?: unknown };
if (typeof mod.default !== "function") throw new Error(`codemod: ${path.relative(root, transformPath)} has no default export function`);

const project = new Project({ tsConfigFilePath: path.join(root, workspace, "tsconfig.json") });
await (mod.default as Codemod)(project, transformArgs);

const changed = project.getSourceFiles().filter((sf) => !sf.isSaved());
for (const sf of changed) console.log(`${write ? "wrote" : "would change"}  ${path.relative(root, sf.getFilePath())}`);
if (write) await project.save();
console.log(`codemod ${transformName}: ${changed.length} file(s) ${write ? "written" : "would change (dry run; --write saves)"}`);
