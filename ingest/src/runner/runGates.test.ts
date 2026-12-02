import { describe, expect, it } from "vitest";
import { parseNonNegativeNumber, parsePort } from "../numberArgs.js";
import { readRunGates } from "./runGates.js";

describe("readRunGates", () => {
  it("reads every gate off from an empty environment, but the parallel lanes on", () => {
    expect(readRunGates({})).toEqual({ dryRun: false, parallelLanes: true, parallelBankSessions: false });
    expect(readRunGates({ NW_TRACKER_PARALLEL_LANES: "0", NW_TRACKER_PARALLEL_BANK_SESSIONS: "1" })).toMatchObject({
      parallelLanes: false,
      parallelBankSessions: true,
    });
    expect(() => readRunGates({ NW_TRACKER_PARALLEL_LANES: "maybe" })).toThrow(/NW_TRACKER_PARALLEL_LANES/);
  });

  it("reads the flag rule's spellings", () => {
    expect(readRunGates({ INGEST_RUN_DRY: " YES " })).toMatchObject({ dryRun: true });
    expect(readRunGates({ INGEST_RUN_DRY: "0" })).toMatchObject({ dryRun: false });
  });

  it("a mistyped gate throws, naming the variable", () => {
    expect(() => readRunGates({ INGEST_RUN_DRY: "on" })).toThrow(/INGEST_RUN_DRY/);
  });
});

describe("number arguments", () => {
  it("a port: unset is the default, anything but a port throws", () => {
    expect(parsePort("INGEST_SERVICE_PORT", undefined, 3002)).toBe(3002);
    expect(parsePort("INGEST_SERVICE_PORT", " ", 3002)).toBe(3002);
    expect(parsePort("INGEST_SERVICE_PORT", "3399", 3002)).toBe(3399);
    for (const bad of ["abc", "0", "70000", "30.5"]) {
      expect(() => parsePort("INGEST_SERVICE_PORT", bad, 3002)).toThrow(`INGEST_SERVICE_PORT=${JSON.stringify(bad)}: expected a port`);
    }
  });

  it("a flag's number: not a number ≥ 0 throws", () => {
    expect(parseNonNegativeNumber("--min-interval", "45")).toBe(45);
    expect(parseNonNegativeNumber("--min-interval", "0")).toBe(0);
    for (const bad of ["abc", "", "-5"]) {
      expect(() => parseNonNegativeNumber("--min-interval", bad)).toThrow(`--min-interval=${JSON.stringify(bad)}: expected a number ≥ 0`);
    }
  });
});
