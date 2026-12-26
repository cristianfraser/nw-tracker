import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildLiderReader, liderReaderState, type BuildRunner } from "./readerEnv.js";

describe("Lider BCI's reader environment", () => {
  let repoRoot = "";
  const venv = () => path.join(repoRoot, "ingest", "python", ".scrapling-venv");
  const lock = () => path.join(repoRoot, "ingest", "python", "lider-reader.lock");
  const state = () => liderReaderState(repoRoot);
  beforeEach(() => {
    repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nw-lider-reader-"));
    fs.mkdirSync(path.join(repoRoot, "ingest", "python"), { recursive: true });
    fs.writeFileSync(lock(), "synthetic==1\n");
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
    expect(state()).toBe("missing");
    b.build();
    expect(b.ran).toEqual([
      expect.stringMatching(/^uv venv /),
      expect.stringMatching(/^uv pip sync .*--require-hashes lider-reader\.lock$/),
      expect.stringContaining("patchright install chromium"),
    ]);
    expect(state()).toBe("current");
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
    expect(() => builder({ "pip sync": 2 }).build()).toThrow(/pip sync.*exit 2.*lider-reader-build\.log/);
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
    expect(state()).toBe("current");
  });

  it("a killed build is not ready, and the next one starts over", () => {
    halfBuilt(GONE);
    expect(state()).toBe("missing");
    builder().build();
    expect(state()).toBe("current");
    expect(fs.existsSync(path.join(venv(), "half"))).toBe(false);
  });

  /** An environment somebody built by hand: it runs, and nothing says from what. */
  const byHand = () => {
    fs.mkdirSync(path.join(venv(), "bin"), { recursive: true });
    for (const file of ["bin/python", "old"]) fs.writeFileSync(path.join(venv(), file), "");
  };
  const old = () => path.join(venv(), "old");

  it("builds again over an environment built by hand, or from another lock", () => {
    byHand();
    expect(state()).toBe("outdated");
    builder().build();
    expect(state()).toBe("current");
    expect([old(), `${venv()}.previous`].filter((f) => fs.existsSync(f))).toEqual([]);
    fs.writeFileSync(lock(), "synthetic==2\n");
    expect(state()).toBe("outdated");
    const b = builder();
    b.build();
    expect(b.ran).toHaveLength(3);
    expect(state()).toBe("current");
  });

  it("puts the working environment back when its successor fails to build, and after a killed build too", () => {
    byHand();
    expect(() => builder({ "patchright install": 1 }).build()).toThrow(/patchright install/);
    expect(state()).toBe("outdated");
    expect(fs.existsSync(old())).toBe(true);
    expect([`${venv()}.previous`, marker()].filter((f) => fs.existsSync(f))).toEqual([]);
    // Killed with the old one set aside: the marker stays, and the next build that fails brings it back.
    fs.renameSync(venv(), `${venv()}.previous`);
    halfBuilt(GONE);
    expect(() => builder({ "pip sync": 1 }).build()).toThrow(/pip sync/);
    expect(fs.existsSync(old())).toBe(true);
    expect(state()).toBe("outdated");
  });

  it("names the missing program", () => {
    expect(() => builder({ "uv venv": "ENOENT" }).build()).toThrow("uv is not installed (brew install uv)");
  });
});
