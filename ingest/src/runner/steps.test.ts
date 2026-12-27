import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ingestRunStepSchema } from "nw-tracker-contracts";
import { processStepRunner, readIngestScripts, runStepRecord, shellQuote, stepCommandLine, STEP_TIMEOUT_EXIT_CODE } from "./steps.js";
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

/** Whether the process is gone within 5 s: a killed process takes a while to go on a busy machine. */
async function gone(pid: number): Promise<boolean> {
  for (let waited = 0; waited < 5000 && alive(pid); waited += 50) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return !alive(pid);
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
});

describe("runStepRecord", () => {
  it("marks a timed-out step with its reason first and timed_out, and leaves the field out otherwise", () => {
    const killed = runStepRecord("fetch Santander", false, 600, { problems: ["login"] }, 600_000);
    expect(killed).toMatchObject({ label: "fetch Santander", ok: false, timed_out: true, problems: ["timed out after 10 min", "login"] });
    expect("timed_out" in runStepRecord("x", false, 1, {})).toBe(false);
  });

  it("carries a quiet failure on a failed step only", () => {
    expect(runStepRecord("Santander promotions", false, 3, { problems: ["wall"] }, null, true)).toMatchObject({ ok: false, failure: "log" });
    expect("failure" in runStepRecord("Santander promotions", true, 3, {}, null, true)).toBe(false);
    expect("failure" in runStepRecord("fetch", false, 3, {})).toBe(false);
  });

  it("marks a step that failed on a latched login as latched, never a timed-out or passing one", () => {
    expect(runStepRecord("fetch Santander", false, 2, { problems: ["Not logging in"], login_latched: true })).toMatchObject({ ok: false, failure: "latched" });
    // The latch wins over an atom's quiet failure: the bank-login key reports it.
    expect(runStepRecord("fetch Santander", false, 2, { login_latched: true }, null, true)).toMatchObject({ failure: "latched" });
    expect("failure" in runStepRecord("fetch Santander", false, 600, { login_latched: true }, 600_000)).toBe(false);
    expect("failure" in runStepRecord("fetch Santander", true, 2, { login_latched: true })).toBe(false);
  });
});

describe("what a step says on its way to the server", () => {
  it("holds no address with the person's data, in any of its texts", () => {
    const text = "Timeout at https://bank.example.test/v2/11111111-1/files?rut=11111111-1#t";
    const said = { problems: [text], notices: [text], keyed_notices: { families: ["lider-card-listing" as const], notices: [{ key: "k", text, facts: [text] }] } };
    const failed = runStepRecord("fetch", false, 1, said);
    const passed = runStepRecord("fetch", true, 1, { ...said, nothing_to_do: text });
    const redacted = "Timeout at https://bank.example.test/v2/«id»/files";
    expect(failed).toMatchObject({ problems: [redacted], notices: [redacted], keyed_notices: { notices: [{ key: "k", text: redacted, facts: [redacted] }] } });
    expect(passed).toMatchObject({ nothing: redacted, notices: [redacted] });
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

  it.each([false, true])("redacts the addresses a step prints by itself, also one cut between two writes (concurrent: %s)", async (concurrent) => {
    const file = path.join(dir, "print.sh");
    fs.writeFileSync(file, "printf 'á at https://bank.example.test/v2/1111'; sleep 0.2; printf '1111-1/files\\nno newline'\nprintf 'Error: https://bank.example.test/11111111-1' >&2\n");
    const x = processStepRunner({ cwd: dir, logFd, concurrent, scripts: { print: `sh ${file}` } });
    await x.step("print", { script: "print", args: [], timeoutMs: 10_000 });
    const text = fs.readFileSync(path.join(dir, "run.log"), "utf8");
    expect(text).toContain("á at https://bank.example.test/v2/«id»/files\n");
    expect(text).toContain("no newline");
    expect(text).not.toContain("1111");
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
    expect(await gone(Number(fs.readFileSync(pidFile, "utf8")))).toBe(true);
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
    expect(await gone(Number(fs.readFileSync(pidFile, "utf8")))).toBe(true);
  }, 15_000);

  // What Playwright does with Chrome: a child in a process group of its own, which a signal to the
  // step's group never reaches (2026-12-15: an orphaned Chrome kept the promotions profile).
  const startsOwnGroup = (pidFile: string, after: string) =>
    `node -e 'const c = require("node:child_process").spawn("sleep", ["60"], { detached: true, stdio: "ignore" }); require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(c.pid)); ${after}'`;

  it("kills the process groups the step started at the time limit, from a step that ignores SIGTERM", async () => {
    const pidFile = path.join(dir, "browser.pid");
    const x = processStepRunner({
      cwd: dir,
      logFd,
      killGraceMs: 300,
      scripts: { hang: startsOwnGroup(pidFile, `process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);`) },
    });
    const r = await x.step("hang", { script: "hang", args: [], timeoutMs: 3000 });
    expect(r.timedOut).toBe(true);
    const pid = Number(fs.readFileSync(pidFile, "utf8"));
    expect(await gone(pid)).toBe(true);
    expect(fs.readFileSync(path.join(dir, "run.log"), "utf8")).toContain(`the step started process group ${pid}`);
  }, 15_000);

  it("kills the process groups a finished step's leftover started", async () => {
    const pidFile = path.join(dir, "browser.pid");
    const x = processStepRunner({
      cwd: dir,
      logFd,
      killGraceMs: 300,
      // The shell exits once the node it left running has started its own-group child.
      scripts: { leaves: `${startsOwnGroup(pidFile, "setInterval(() => {}, 1000);")} & while [ ! -s ${pidFile} ]; do sleep 0.05; done; exit 0` },
    });
    const r = await x.step("leaves", { script: "leaves", args: [], timeoutMs: 10_000 });
    expect(r).toMatchObject({ ok: true, timedOut: false });
    expect(await gone(Number(fs.readFileSync(pidFile, "utf8")))).toBe(true);
  }, 15_000);

  it("runs steps at the same time with a result file each, and writes each step's output as one block", async () => {
    // Each step reports its own count after the other has started, and prints between pauses.
    const script = (n: number, pause: string) =>
      `for i in 1 2 3; do echo "step${n} line $i"; sleep ${pause}; done; printf '{"staged": ${n}}' > "$NW_INGEST_STEP_RESULT"`;
    const x = processStepRunner({ cwd: dir, logFd, concurrent: true, scripts: { one: script(1, "0.05"), two: script(2, "0.07") } });
    const [a, b] = await Promise.all([
      x.step("one", { script: "one", args: [], timeoutMs: 10_000 }),
      x.step("two", { script: "two", args: [], timeoutMs: 10_000 }),
    ]);
    expect(a.result).toEqual({ staged: 1 });
    expect(b.result).toEqual({ staged: 2 });
    expect(a.record).toMatchObject({ label: "one", ok: true });
    const log = fs.readFileSync(path.join(dir, "run.log"), "utf8");
    // Both start lines come first (a hung step shows at once), then each step's output in one piece.
    expect(log.indexOf("=== two (started")).toBeLessThan(log.indexOf("step1 line 1"));
    for (const n of [1, 2]) {
      const block = log.slice(log.indexOf(`step${n} line 1`), log.indexOf(`step${n} line 3`));
      expect(block).toBe(`step${n} line 1\nstep${n} line 2\n`);
    }
  }, 15_000);

  it("throws on an unknown script before spawning anything", async () => {
    const x = processStepRunner({ cwd: dir, logFd, scripts: {} });
    await expect(x.step("x", { script: "nope", args: [], timeoutMs: 1000 })).rejects.toThrow(/unknown ingest script/);
  });
});

describe("a step's count", () => {
  it("is staged plus inserted when it reported either, zero for an import with nothing staged, and absent otherwise", () => {
    expect(runStepRecord("a", true, 1, { staged: 2, inserted: 1 }).found).toBe(3);
    expect(runStepRecord("b", true, 1, { inserted: 0 }).found).toBe(0);
    const none = runStepRecord("c", true, 1, { nothing_to_do: "no staged receipts" });
    expect(none).toMatchObject({ found: 0, nothing: "no staged receipts" });
    expect(runStepRecord("d", true, 1, { fetch: ["x"] })).not.toHaveProperty("found");
    expect(runStepRecord("e", false, 1, { inserted: 0 })).not.toHaveProperty("found");
  });
});

describe("a step's keyed notices", () => {
  it("rides on the report as judged, passed or failed, and is left out when the step judged none", () => {
    const keyed = { families: ["racional-detail" as const], notices: [{ key: "ingest-notice:racional-detail:racional", text: "x".repeat(1200), facts: ["a", "b"] }] };
    const record = runStepRecord("Racional crawl", true, 1, { keyed_notices: keyed });
    expect(ingestRunStepSchema.safeParse(record).success).toBe(true);
    expect(record.keyed_notices?.notices[0]?.text).toHaveLength(1000);
    expect(record.keyed_notices?.notices[0]?.facts).toEqual(["a", "b"]);
    expect(record).not.toHaveProperty("notices");
    expect(runStepRecord("Racional crawl", false, 1, { keyed_notices: { families: ["racional-detail"], notices: [] } }).keyed_notices).toEqual({ families: ["racional-detail"], notices: [] });
    expect(runStepRecord("Racional crawl", true, 1, {})).not.toHaveProperty("keyed_notices");
  });
});

describe("a step's failure class from its exit status", () => {
  it("states Lider BCI's wait for a person as a latched login and its login stall as a timeout", () => {
    const command = atomCommand(ATOMS.liderSession, "hourly");
    expect(command.exitClasses).toEqual({ 3: { class: "needs_owner", kind: "login_challenge" }, 4: { class: "transient", kind: "timeout" }, 5: { class: "transient", kind: "challenge_token" }, 127: { class: "needs_owner", kind: "not_installed" } });
    expect(command.latchedExitCode).toBe(3);
  });

  it("says which command installs Lider BCI's reader when its Python environment was never built", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nw-steps-exit-"));
    const logFd = fs.openSync(path.join(dir, "run.log"), "a");
    try {
      // The committed script, in a folder with no environment: the shell's own 127.
      const command = atomCommand(ATOMS.liderSession, "hourly");
      const script = readIngestScripts(path.join(import.meta.dirname, "..", ".."))[command.script]!;
      const x = processStepRunner({ cwd: dir, logFd, scripts: { [command.script]: script } });
      await x.step("fetch Lider BCI (hourly)", command);
      expect(x.steps[0]).toMatchObject({
        ok: false,
        failure_class: { class: "needs_owner", kind: "not_installed" },
        problems: [expect.stringContaining("npm run build:lider-reader -w nw-tracker-ingest")],
      });
      expect(ingestRunStepSchema.safeParse(x.steps[0]).success).toBe(true);
    } finally {
      fs.closeSync(logFd);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("records the exit status's class on the failed step", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nw-steps-exit-"));
    const logFd = fs.openSync(path.join(dir, "run.log"), "a");
    try {
      const x = processStepRunner({ cwd: dir, logFd, scripts: { three: "exit 3", one: "exit 1" } });
      const classes = { 3: { class: "needs_owner", kind: "login_challenge" } } as const;
      await x.step("three", { script: "three", args: [], timeoutMs: 10_000, exitClasses: classes, latchedExitCode: 3 });
      await x.step("one", { script: "one", args: [], timeoutMs: 10_000, exitClasses: classes, latchedExitCode: 3 });
      expect(x.steps[0]).toMatchObject({ ok: false, failure: "latched", failure_class: { class: "needs_owner", kind: "login_challenge" } });
      expect(x.steps[1]).not.toHaveProperty("failure_class");
      expect(x.steps[1]).not.toHaveProperty("failure");
    } finally {
      fs.closeSync(logFd);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
