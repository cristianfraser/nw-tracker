/**
 * `npm run report` (repo root): writes the problem report (`problemReport.ts`) to a file for the person
 * to read and send by hand. It sends nothing: its only requests ask this computer's own server and
 * ingest service whether they answer. `-- --out=<file>` writes it elsewhere.
 */
import fs from "node:fs";
import path from "node:path";
import { resolveCfraserDir, resolveRepoRoot, writeFileAtomic } from "../paths.js";
import { personalSections } from "./privacyCheck.js";
import { buildProblemReport } from "./problemReport.js";

const HEADER = [
  "nw-tracker problem report",
  "",
  "Read this file before you send it. It was made on this computer and nothing was sent.",
  "It holds counts, codes and places in the published code: no names, amounts, accounts, documents or messages.",
];

const args = process.argv.slice(2);
const unknown = args.filter((a) => !a.startsWith("--out="));
if (unknown.length > 0) throw new Error(`npm run report takes only --out=<file> (got ${unknown.join(" ")})`);

const repoRoot = resolveRepoRoot();
const dataDir = path.join(repoRoot, "server", "data");
// As `server/src/db.ts` finds it, which cannot be asked: importing it migrates the database.
const databaseFile = path.resolve(dataDir, process.env.NW_TRACKER_TEST_DB?.trim() || "nw-tracker.db");
const out = path.resolve(repoRoot, args[0]?.slice("--out=".length) || "problem-report.txt");

console.log("Reading this installation (a large database takes a minute). Nothing is changed or sent.");
const report = await buildProblemReport({ repoRoot, cfraserDir: resolveCfraserDir(), databaseFile, env: process.env, now: new Date() });
const refused = personalSections(report);
if (refused.length > 0) {
  // A file of an earlier run must not pass for this one.
  fs.rmSync(out, { force: true });
  console.error("The report was not written: something in it looks personal, which must never happen.");
  for (const { title, found } of refused) console.error(`  - section «${title}»: ${found}`);
  console.error("Tell the maintainer these lines, which hold nothing of yours.");
  process.exitCode = 1;
} else {
  try {
    writeFileAtomic(out, [...HEADER, ...report.sections.flatMap((s) => ["", `== ${s.title}`, ...s.lines]), ""].join("\n"));
    console.log(`\nWritten: ${out}\nRead it before you send it. Send it privately to the maintainer you know: a GitHub issue is public (CONTRIBUTING.md).`);
  } catch (err) {
    const why = { ENOSPC: "the disk is full", EACCES: "this user may not write there", EROFS: "that disk is read only", ENOENT: "that folder does not exist", EISDIR: "that is a folder" }[(err as NodeJS.ErrnoException).code ?? ""];
    if (why === undefined) throw err;
    console.error(`The report could not be written to ${out}: ${why}. Another place: npm run report -- --out=<file>`);
    process.exitCode = 1;
  }
}
