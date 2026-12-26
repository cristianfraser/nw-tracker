import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildLiderReader, liderReaderReady, type BuildRunner } from "./readerEnv.js";

describe("Lider BCI's reader environment", () => {
  let repoRoot = "";
  const venv = () => path.join(repoRoot, "ingest", "python", ".scrapling-venv");
  beforeEach(() => {
    repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nw-lider-reader-"));
    fs.mkdirSync(path.join(repoRoot, "ingest", "python"), { recursive: true });
  });
  afterEach(() => fs.rmSync(repoRoot, { recursive: true, force: true }));

  /** Stands in for uv and patchright, and installs nothing: `uv venv` leaves an interpreter; the command `fails` names ends as it says. */
  function builder(fails: Record<string, ReturnType<BuildRunner>> = {}) {
    const ran: string[] = [];
    const run: BuildRunner = (command, cwd) => {
      const line = command.join(" ");
      ran.push(line);
      const failure = Object.entries(fails).find(([part]) => line.includes(part));
      if (failure) return failure[1];
      if (line.startsWith("uv venv")) {
        fs.mkdirSync(path.join(cwd, ".scrapling-venv", "bin"), { recursive: true });
        fs.writeFileSync(path.join(cwd, ".scrapling-venv", "bin", "python"), "");
      }
      return 0;
    };
    return { ran, build: () => buildLiderReader({ say: () => undefined, repoRoot, run }) };
  }

  it("is built once, with its packages and its browser", () => {
    const b = builder();
    expect(liderReaderReady(repoRoot)).toBe(false);
    b.build();
    expect(b.ran).toEqual([expect.stringMatching(/^uv venv /), expect.stringContaining("scrapling[fetchers]"), expect.stringContaining("patchright install chromium")]);
    expect(liderReaderReady(repoRoot)).toBe(true);
    b.build();
    expect(b.ran).toHaveLength(3);
  });

  const marker = () => `${venv()}.building`;
  const halfBuilt = (pid: number) => {
    fs.mkdirSync(path.join(venv(), "bin"), { recursive: true });
    for (const file of ["bin/python", "half"]) fs.writeFileSync(path.join(venv(), file), "");
    fs.writeFileSync(marker(), String(pid));
  };
  /** A process number nothing runs under. */
  const GONE = 2 ** 31 - 1;

  it("a build that fails leaves nothing behind, and says why", () => {
    expect(() => builder({ "pip install": 2 }).build()).toThrow(/pip install.*exit 2.*lider-reader-build\.log/);
    expect(() => builder({ "patchright install": "ETIMEDOUT" }).build()).toThrow(/patchright install.*not done after 15 min/);
    expect([venv(), marker()].filter((f) => fs.existsSync(f))).toEqual([]);
  });

  it("refuses while another process builds it, and touches nothing of its build", () => {
    // The test runner's own parent: a process that is there.
    halfBuilt(process.ppid);
    const b = builder();
    expect(() => b.build()).toThrow(/another command is installing it already/);
    expect(b.ran).toEqual([]);
    expect(fs.existsSync(path.join(venv(), "half"))).toBe(true);
    // Nothing builds that long: the number is another process's by now.
    fs.utimesSync(marker(), new Date(0), new Date(0));
    b.build();
    expect(liderReaderReady(repoRoot)).toBe(true);
  });

  it("a killed build is not ready, and the next one starts over", () => {
    halfBuilt(GONE);
    expect(liderReaderReady(repoRoot)).toBe(false);
    builder().build();
    expect(liderReaderReady(repoRoot)).toBe(true);
    expect(fs.existsSync(path.join(venv(), "half"))).toBe(false);
  });

  it("names the missing program", () => {
    expect(() => builder({ "uv venv": "ENOENT" }).build()).toThrow("uv is not installed (brew install uv)");
  });
});
