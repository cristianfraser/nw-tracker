/**
 * Finding the processes a step or an earlier run left behind, from `ps`.
 *
 * Playwright launches Chrome `detached`, so Chrome leads a process group of its own: a signal to a
 * step's group never reaches it, and once the step's node dies Chrome is reparented to launchd and
 * nothing links it to the step any more (2026-12-15: an orphaned Chrome held the Santander
 * promotions profile). The runner walks a step's tree while it is still whole
 * ({@link foreignDescendantGroups}); a browser launch ends whatever still holds its profile
 * ({@link profileHolders}).
 */
import { execFileSync } from "node:child_process";

export type ProcessRow = { pid: number; ppid: number; pgid: number };

/** `ps -Ao pid=,ppid=,pgid=`'s lines; a line that is not three numbers is left out. */
export function parseProcessTable(text: string): ProcessRow[] {
  const rows: ProcessRow[] = [];
  for (const line of text.split("\n")) {
    const fields = line.trim().split(/\s+/);
    if (fields.length !== 3 || !fields.every((f) => /^\d+$/.test(f))) continue;
    const [pid, ppid, pgid] = fields.map(Number) as [number, number, number];
    rows.push({ pid, ppid, pgid });
  }
  return rows;
}

/**
 * The process groups, other than the step's own, of everything descending from the step: the walk
 * starts at every member of the step's group (`stepGroup`, its leader's pid) — the shell may be gone
 * while the node it started lives on — and follows parent links down. Groups 0 and 1, and
 * `exclude` (the runner's own), are never returned: a signal to one would reach far more than the step.
 */
export function foreignDescendantGroups(rows: readonly ProcessRow[], stepGroup: number, exclude: number): number[] {
  const children = new Map<number, ProcessRow[]>();
  for (const row of rows) children.set(row.ppid, [...(children.get(row.ppid) ?? []), row]);
  const seen = new Set<number>();
  const queue = rows.filter((r) => r.pid === stepGroup || r.pgid === stepGroup);
  const groups = new Set<number>();
  while (queue.length > 0) {
    const row = queue.shift()!;
    if (seen.has(row.pid)) continue;
    seen.add(row.pid);
    if (row.pgid !== stepGroup && row.pgid > 1 && row.pgid !== exclude) groups.add(row.pgid);
    queue.push(...(children.get(row.pid) ?? []));
  }
  return [...groups];
}

/** The machine's processes now (`ps -Ao pid=,ppid=,pgid=`). Throws when `ps` fails. */
export function readProcessTable(): ProcessRow[] {
  return parseProcessTable(execFileSync("ps", ["-Ao", "pid=,ppid=,pgid="], { encoding: "utf8", timeout: 5000 }));
}

/**
 * The pids of `uid`'s processes whose command line carries `--user-data-dir=<profileDir>` exactly
 * (the argument ends there: the `santander` profile is not `santander-promos`'s), from the lines
 * of `ps -Awwo pid=,uid=,args=`. Chrome's helpers carry the argument too.
 */
export function profileHolders(psText: string, uid: number, profileDir: string): number[] {
  const arg = `--user-data-dir=${profileDir}`;
  const pids: number[] = [];
  for (const line of psText.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (!m || Number(m[2]) !== uid) continue;
    const command = m[3]!;
    for (let at = command.indexOf(arg); at !== -1; at = command.indexOf(arg, at + 1)) {
      const next = command[at + arg.length];
      if (next === undefined || next === " ") {
        pids.push(Number(m[1]));
        break;
      }
    }
  }
  return pids;
}

/** The current user's processes holding `profileDir` (see {@link profileHolders}). Throws when `ps` fails. */
export function findProfileHolders(profileDir: string): number[] {
  const text = execFileSync("ps", ["-Awwo", "pid=,uid=,args="], { encoding: "utf8", timeout: 5000, maxBuffer: 64 * 1024 * 1024 });
  return profileHolders(text, process.getuid!(), profileDir).filter((pid) => pid !== process.pid);
}
