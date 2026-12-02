import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { breakStaleLock, withFileLockSync } from "./fileLock.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const TSX = path.resolve(here, "..", "..", "node_modules", ".bin", "tsx");

let dir = "";
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "vitest-file-lock-"));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

/** Run `code` (TypeScript, may import this package's modules by absolute path) in `n` processes at once. */
async function inProcesses(n: number, code: string, env: NodeJS.ProcessEnv = {}): Promise<void> {
  const codes = await Promise.all(
    Array.from({ length: n }, (_, i) =>
      new Promise<number>((resolve) => {
        const child = spawn(TSX, ["-e", code], { env: { ...process.env, ...env, WORKER: String(i) }, stdio: ["ignore", "ignore", "inherit"] });
        child.on("close", (c) => resolve(c ?? 1));
      })
    )
  );
  expect(codes).toEqual(Array(n).fill(0));
}

describe("withFileLockSync", () => {
  it("serializes read-modify-writes of one file across processes", async () => {
    const file = path.join(dir, "counter.json");
    fs.writeFileSync(file, JSON.stringify({ n: 0 }));
    await inProcesses(
      4,
      `import fs from "node:fs";
       import { withFileLockSync } from ${JSON.stringify(path.join(here, "fileLock.ts"))};
       for (let i = 0; i < 40; i++) withFileLockSync(${JSON.stringify(file)}, () => {
         const s = JSON.parse(fs.readFileSync(${JSON.stringify(file)}, "utf8"));
         s.n += 1;
         fs.writeFileSync(${JSON.stringify(file)}, JSON.stringify(s));
       });`
    );
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({ n: 160 });
    expect(fs.existsSync(`${file}.lock`)).toBe(false);
  }, 30_000);

  it("takes over a lock whose holder is gone, and waits for a live one until its time runs out", () => {
    const file = path.join(dir, "state.json");
    // A pid no process has (above the kernel's maximum).
    fs.writeFileSync(`${file}.lock`, "99999999 dead");
    expect(withFileLockSync(file, () => 7)).toBe(7);
    expect(fs.existsSync(`${file}.lock`)).toBe(false);
    fs.writeFileSync(`${file}.lock`, `${process.pid} other`);
    expect(() => withFileLockSync(file, () => 1, { timeoutMs: 100 })).toThrow(/could not lock .*state\.json/);
    // An old lock outlived any critical section.
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(`${file}.lock`, old, old);
    expect(withFileLockSync(file, () => 2)).toBe(2);
  });

  it("never removes a lock another waiter took after both judged the old one stale", () => {
    const lock = path.join(dir, "state.json.lock");
    // The waiter judged «99999999 dead» stale, but another waiter broke it and took the lock first.
    fs.writeFileSync(lock, `${process.pid} fresh`);
    breakStaleLock(lock, "99999999 dead", "holder pid 99999999 is gone");
    expect(fs.readFileSync(lock, "utf8")).toBe(`${process.pid} fresh`);
    expect(fs.existsSync(`${lock}.break`)).toBe(false);
    // The lock it judged is removed.
    fs.writeFileSync(lock, "99999999 dead");
    breakStaleLock(lock, "99999999 dead", "holder pid 99999999 is gone");
    expect(fs.existsSync(lock)).toBe(false);
  });

  it("leaves the lock to a live breaker, and clears a dead breaker's break file", () => {
    const lock = path.join(dir, "state.json.lock");
    fs.writeFileSync(lock, "99999999 dead");
    fs.writeFileSync(`${lock}.break`, `${process.pid}`);
    breakStaleLock(lock, "99999999 dead", "gone");
    expect(fs.existsSync(lock)).toBe(true);
    fs.writeFileSync(`${lock}.break`, "99999999");
    breakStaleLock(lock, "99999999 dead", "gone");
    expect(fs.existsSync(`${lock}.break`)).toBe(false);
    expect(withFileLockSync(path.join(dir, "state.json"), () => 3)).toBe(3);
  });

  it("lets one waiter at a time take over dead holders' locks", async () => {
    const file = path.join(dir, "counter.json");
    fs.writeFileSync(file, JSON.stringify({ n: 0 }));
    fs.writeFileSync(`${file}.lock`, "99999999 dead");
    await inProcesses(
      4,
      `import fs from "node:fs";
       import { withFileLockSync } from ${JSON.stringify(path.join(here, "fileLock.ts"))};
       for (let i = 0; i < 40; i++) {
         withFileLockSync(${JSON.stringify(file)}, () => {
           const s = JSON.parse(fs.readFileSync(${JSON.stringify(file)}, "utf8"));
           s.n += 1;
           fs.writeFileSync(${JSON.stringify(file)}, JSON.stringify(s));
         });
         // Leave a dead holder's lock behind now and then, so the waiters keep breaking one.
         if (i % 8 === 0) try { fs.writeFileSync(${JSON.stringify(`${file}.lock`)}, "99999999 dead", { flag: "wx" }); } catch {}
       }`
    );
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({ n: 160 });
  }, 30_000);

  it("releases the lock when the critical section throws", () => {
    const file = path.join(dir, "state.json");
    expect(() =>
      withFileLockSync(file, () => {
        throw new Error("boom");
      })
    ).toThrow("boom");
    expect(fs.existsSync(`${file}.lock`)).toBe(false);
  });
});

describe("the document ledger and the run guard under parallel lanes", () => {
  it("keeps every document recorded by commands running at the same time", async () => {
    await inProcesses(
      4,
      `import { recordDocument } from ${JSON.stringify(path.join(here, "documentLedger.ts"))};
       for (let i = 0; i < 25; i++) recordDocument("santander", "doc", process.env.WORKER + "-" + i);`,
      { CFRASER_CSV_DIR: dir }
    );
    const ledger = JSON.parse(fs.readFileSync(path.join(dir, ".scraper-documents.json"), "utf8"));
    expect(ledger.santander.doc).toHaveLength(100);
  }, 30_000);

  it("keeps every bank's attempt when portals record at the same time", async () => {
    await inProcesses(
      3,
      `import { assertRunAllowed } from ${JSON.stringify(path.join(here, "runGuard.ts"))};
       const banks = ["santander", "afp-uno", "racional"];
       assertRunAllowed(banks[Number(process.env.WORKER)], 30, false);`,
      { CFRASER_CSV_DIR: dir }
    );
    const state = JSON.parse(fs.readFileSync(path.join(dir, ".scraper-run-state.json"), "utf8"));
    expect(Object.keys(state).sort()).toEqual(["afp-uno", "racional", "santander"]);
  }, 30_000);
});
