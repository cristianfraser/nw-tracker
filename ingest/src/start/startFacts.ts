/** The facts `npm start` plans from (`startPlan.ts`), read off this machine and this checkout. */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { DEFAULT_INGEST_SERVICE_PORT, DEFAULT_SERVER_PORT } from "nw-tracker-contracts";
import { parsePort } from "../numberArgs.js";
import { liderSignInNeeded } from "../runner/liderState.js";
import { backupsSkip, loadSetupConfig } from "../setup/setupConfig.js";
import { readMachineFacts } from "./machineFacts.js";
import type { StartFacts } from "./startPlan.js";

export function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once("error", () => resolve(false));
    probe.listen(port, "127.0.0.1", () => probe.close(() => resolve(true)));
  });
}

/** The marker `npm start` leaves in the build it made: the commit it was built from. */
export const buildStampFile = (repoRoot: string): string => path.join(repoRoot, "client", "dist", ".nw-start-build");

export const headCommit = (repoRoot: string): string => execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim();

/** `client/dist` against the commit checked out. */
export function clientBuildOf(repoRoot: string): StartFacts["clientBuild"] {
  if (!fs.existsSync(path.join(repoRoot, "client", "dist", "index.html"))) return "missing";
  const stampFile = buildStampFile(repoRoot);
  const builtFor = fs.existsSync(stampFile) ? fs.readFileSync(stampFile, "utf8").trim() : null;
  return builtFor === headCommit(repoRoot) ? "current" : "stale";
}

export async function readFacts(repoRoot: string): Promise<StartFacts> {
  const dist = path.join(repoRoot, "client", "dist");
  const setup = loadSetupConfig();
  return {
    ...readMachineFacts(repoRoot),
    repoRoot,
    setup,
    backups: backupsSkip() === null,
    databaseExists: fs.existsSync(path.join(repoRoot, "server", "data", "nw-tracker.db")),
    env: process.env,
    liderSignInNeeded: setup?.sources.lider?.enabled === true && liderSignInNeeded(),
    portFree: {
      server: await portFree(parsePort("PORT", process.env.PORT, DEFAULT_SERVER_PORT)),
      ingest: await portFree(parsePort("INGEST_SERVICE_PORT", process.env.INGEST_SERVICE_PORT, DEFAULT_INGEST_SERVICE_PORT)),
    },
    clientBuild: clientBuildOf(repoRoot),
    clientDistIsLink: fs.existsSync(dist) && fs.lstatSync(dist).isSymbolicLink(),
  };
}
