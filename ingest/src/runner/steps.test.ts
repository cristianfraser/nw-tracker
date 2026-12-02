import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { processStepRunner, runStepRecord, shellQuote, stepCommandLine, STEP_TIMEOUT_EXIT_CODE } from "./steps.js";
import { ATOMS, atomCommand } from "./atoms.js";
import { DEFAULT_STEP_TIMEOUT_MS, BANK_SESSION_TIMEOUT_MS, INBOX_PIPELINE_TIMEOUT_MS } from "./stepTimeouts.js";

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("stepCommandLine", () => {
  it("appends quoted arguments to the script's own command string", () => {
    expect(stepCommandLine({ s: "tsx src/a.ts" }, { script: "s", args: ["--days=2", "it's here"] })).toBe(`tsx src/a.ts '--days=2' 'it'\\''s here'`);
    expect(shellQuote("a b; rm -rf x")).toBe("'a b; rm -rf x'");
  });

  it("throws on a script ingest/package.json does not have", () => {
    expect(() => stepCommandLine({ s: "true" }, { script: "nope", args: [] })).toThrow(/unknown ingest script "nope"/);
  });
});

describe("step time limits", () => {
  it("gives bank sessions and the inbox pipeline their own, others the default", () => {
    expect(atomCommand(ATOMS.santanderSession, "balancePoll")).toMatchObject({ script: "fetch:santander", args: ["--balance-poll"], timeoutMs: BANK_SESSION_TIMEOUT_MS });
    expect(atomCommand(ATOMS.inbox, "run").timeoutMs).toBe(INBOX_PIPELINE_TIMEOUT_MS);
    expect(atomCommand(ATOMS.santanderMovements, "run").timeoutMs).toBe(DEFAULT_STEP_TIMEOUT_MS);
  });

  it("every script with a limit exists in ingest/package.json", () => {
    const scripts = JSON.parse(fs.readFileSync(path.join(__dirname, "../../package.json"), "utf8")).scripts as Record<string, string>;
    for (const name of ["fetch:santander", "fetch:lider-bci", "fetch:emails", "import:cfraser-inbox", "audit:cc-parse", "server-task", "fetch:racional"]) {
      expect(scripts[name], name).toBeDefined();
    }
  });
});

describe("runStepRecord", () => {
  it("marks a timed-out step with its reason first and timed_out, and leaves the field out otherwise", () => {
    const killed = runStepRecord("fetch Santander", false, 600, { problems: ["login"] }, 600_000);
    expect(killed).toMatchObject({ label: "fetch Santander", ok: false, timed_out: true, problems: ["timed out after 10 min", "login"] });
    expect("timed_out" in runStepRecord("x", false, 1, {})).toBe(false);
  });
});

describe("processStepRunner", () => {
  let dir: string;
  let logFd: number;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "nw-steps-test-"));
    logFd = fs.openSync(path.join(dir, "run.log"), "a");
  });
  afterEach(() => {
    fs.closeSync(logFd);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("runs a script's command with its arguments and records an ok step", async () => {
    const x = processStepRunner({ cwd: dir, logFd, scripts: { echo: `sh -c 'printf "%s," "$@" > out.txt' sh` } });
    const r = await x.step("echo", { script: "echo", args: ["a", "b c"], timeoutMs: 10_000 });
    expect(r).toMatchObject({ ok: true, code: 0, timedOut: false });
    expect(fs.readFileSync(path.join(dir, "out.txt"), "utf8")).toBe("a,b c,");
    expect(x.steps[0]).toEqual({ label: "echo", ok: true, seconds: expect.any(Number) });
  });

  it("kills the whole process group at the time limit, grandchildren included", async () => {
    const pidFile = path.join(dir, "grandchild.pid");
    const x = processStepRunner({
      cwd: dir,
      logFd,
      killGraceMs: 200,
      scripts: { hang: `sh -c 'sleep 60 & echo $! > ${pidFile}; wait' & wait` },
    });
    const r = await x.step("hang", { script: "hang", args: [], timeoutMs: 700 });
    expect(r).toMatchObject({ ok: false, code: STEP_TIMEOUT_EXIT_CODE, timedOut: true });
    expect(x.steps[0]).toMatchObject({ label: "hang", ok: false, timed_out: true, problems: ["timed out after 1 s"] });
    const pid = Number(fs.readFileSync(pidFile, "utf8"));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(alive(pid)).toBe(false);
  }, 15_000);

  it("sends SIGKILL to a group that ignores SIGTERM", async () => {
    const x = processStepRunner({ cwd: dir, logFd, killGraceMs: 300, scripts: { stubborn: "trap '' TERM; while true; do sleep 1; done" } });
    const started = Date.now();
    const r = await x.step("stubborn", { script: "stubborn", args: [], timeoutMs: 500 });
    expect(r.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(5000);
  }, 15_000);

  it("ends a step whose process exited although a leftover child still holds its output", async () => {
    const pidFile = path.join(dir, "leftover.pid");
    const x = processStepRunner({
      cwd: dir,
      logFd,
      killGraceMs: 200,
      // The script exits at once, leaving a background sleep that inherited stdout and stderr.
      scripts: { leaves: `sleep 60 & echo $! > ${pidFile}; exit 0` },
    });
    const started = Date.now();
    const r = await x.step("leaves", { script: "leaves", args: [], timeoutMs: 5000 });
    expect(r).toMatchObject({ ok: true, code: 0, timedOut: false });
    expect(Date.now() - started).toBeLessThan(3000);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(alive(Number(fs.readFileSync(pidFile, "utf8")))).toBe(false);
  }, 15_000);

  it("throws on an unknown script before spawning anything", async () => {
    const x = processStepRunner({ cwd: dir, logFd, scripts: {} });
    await expect(x.step("x", { script: "nope", args: [], timeoutMs: 1000 })).rejects.toThrow(/unknown ingest script/);
  });
});
