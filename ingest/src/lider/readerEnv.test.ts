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
  function builder(fails: Record<string, number | "ENOENT"> = {}) {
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

  it("a build cut short is not ready, and the next one starts over", () => {
    expect(() => builder({ "pip install": 2 }).build()).toThrow(/pip install.*exit 2.*lider-reader-build\.log/);
    expect(fs.existsSync(path.join(venv(), "bin", "python"))).toBe(true);
    expect(liderReaderReady(repoRoot)).toBe(false);
    fs.writeFileSync(path.join(venv(), "half"), "");
    builder().build();
    expect(liderReaderReady(repoRoot)).toBe(true);
    expect(fs.existsSync(path.join(venv(), "half"))).toBe(false);
  });

  it("names the missing program", () => {
    expect(() => builder({ "uv venv": "ENOENT" }).build()).toThrow("uv is not installed (brew install uv)");
  });
});
