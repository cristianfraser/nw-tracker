/**
 * What this machine has of what the app needs, read for `npm start` and `npm run setup`; what is
 * missing from it is decided in `startPlan.ts`.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { liderReaderState } from "../lider/readerEnv.js";
import type { MachineFacts } from "./startPlan.js";

function onPath(tool: string): boolean {
  return (process.env.PATH ?? "").split(path.delimiter).some((dir) => dir !== "" && fs.existsSync(path.join(dir, tool)));
}

/** What the environment lacks of its lock, asked of its own interpreter; one that cannot answer is as unusable as a stale one. */
function pythonEnvBehind(python: string): string[] {
  const interpreter = path.join(python, ".venv", "bin", "python");
  if (!fs.existsSync(interpreter)) return [];
  const check = spawnSync(interpreter, ["-B", path.join(python, "env_lock_check.py")], { encoding: "utf8" });
  if (check.status !== 0) return [`it could not be checked: ${check.error?.message ?? check.stderr.trim().split("\n").at(-1) ?? ""}`];
  return check.stdout.split("\n").filter((line) => line !== "");
}

export function readMachineFacts(repoRoot: string): MachineFacts {
  const python = path.join(repoRoot, "ingest", "python");
  return {
    platform: process.platform,
    nodeVersion: process.versions.node,
    wantedNodeVersion: fs.readFileSync(path.join(repoRoot, ".nvmrc"), "utf8").trim(),
    has: {
      dependencies: fs.existsSync(path.join(repoRoot, "node_modules", ".bin", "tsx")),
      sqlite: spawnSync(process.execPath, ["-e", 'require("better-sqlite3")(":memory:")'], { cwd: path.join(repoRoot, "server"), stdio: "ignore" }).status === 0,
      qpdf: onPath("qpdf"),
      pdftotext: onPath("pdftotext"),
      pythonEnv: fs.existsSync(path.join(python, ".venv", "bin", "python")),
      liderReader: liderReaderState(repoRoot),
      uv: onPath("uv"),
      chrome: ["/Applications", path.join(os.homedir(), "Applications")].some((dir) => fs.existsSync(path.join(dir, "Google Chrome.app"))),
    },
    pythonEnvBehind: pythonEnvBehind(python),
  };
}
