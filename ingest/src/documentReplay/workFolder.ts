/** The folder a replay works in: a person's documents and database, the owner's alone, and gone with the replay. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { foreignDescendantGroups, readProcessTable } from "../processTree.js";

/** Runs `work` in a new folder and deletes it after, also when a signal ends the replay first (a `finally` alone does not run then). */
export async function inWorkFolder<T>(keep: boolean, work: (dir: string) => Promise<T>): Promise<T> {
  // Mode 0700. Short, and resolved: tsx's sockets live under it and a socket's path has ~100 characters.
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nw-replay-")));
  const end = () => {
    if (keep) console.log(`kept ${dir}: it holds personal documents`);
    // Retried: a process killed just now may still have been writing.
    else fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  };
  const stop = (signal: NodeJS.Signals) => {
    try {
      endStartedGroups();
    } finally {
      end();
      process.exit(128 + os.constants.signals[signal]);
    }
  };
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  for (const s of signals) process.on(s, stop);
  try {
    return await work(dir);
  } finally {
    for (const s of signals) process.off(s, stop);
    end();
  }
}

/** Kills every process group this process's descendants lead: the replay's own, and one per step. */
function endStartedGroups(): void {
  const rows = readProcessTable();
  const own = rows.find((r) => r.pid === process.pid)?.pgid ?? process.pid;
  for (const group of foreignDescendantGroups(rows, process.pid, own)) {
    try {
      process.kill(-group, "SIGKILL");
    } catch (err) {
      // EPERM: macOS's answer for a group whose last member is not reaped yet.
      if (!["ESRCH", "EPERM"].includes((err as NodeJS.ErrnoException).code ?? "")) throw err;
    }
  }
}
