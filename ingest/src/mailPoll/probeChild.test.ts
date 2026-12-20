import { describe, expect, it } from "vitest";
import { parseProbeOutput, runMailProbeChild } from "./probeChild.js";

const run = (commandLine: string, timeoutMs = 5_000) => runMailProbeChild({ cwd: process.cwd(), commandLine, timeoutMs });

describe("mail probe child", () => {
  it("reads the one stdout line", async () => {
    expect(await run(`echo 'log' >&2; echo '{"due":[],"ms":3}'`)).toEqual({ due: [], ms: 3 });
  });

  it("throws on a non-zero exit, with the stderr tail", async () => {
    await expect(run("echo boom >&2; exit 1")).rejects.toThrow(/exited 1: boom/);
  });

  it("throws on output that is not an answer", async () => {
    await expect(run("echo nope")).rejects.toThrow(/mail probe answer/);
    expect(() => parseProbeOutput("")).toThrow(/expected one/);
  });

  it("kills a probe past its time limit", async () => {
    await expect(run("sleep 30", 200)).rejects.toThrow(/timed out/);
  });
});
