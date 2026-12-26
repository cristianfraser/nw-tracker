import fs from "node:fs";
import { saveSetupConfig, setupConfigPath, SOURCE_IDS } from "../setup/setupConfig.js";
import os from "node:os";
import path from "node:path";
import {
  ingestRunCompletionSchema,
  ingestRunProgressSchema,
  ingestRunProgressShapeProblem,
  ingestRunRequestSchema,
  ingestRunShapeSchema,
  type IngestRunPlannedUnit,
  type IngestRunProgress,
} from "nw-tracker-contracts";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { runRequestedRun } from "./runRequest.js";
import type { StepRunner } from "./steps.js";

/**
 * The completion the feeder sends carries the run's shape: the units the poll declared and every
 * step tagged with its unit, on a clean run and on one whose poll throws. The run log and the
 * state files go to a temporary cfraser folder.
 */

let dir = "";
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "nw-run-request-"));
  vi.stubEnv("CFRASER_CSV_DIR", dir);
});
afterAll(() => {
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

/** Every step passes with an empty result; a step whose script is `throwOn` throws (a bug in the runner). */
function fakeRunner(throwOn: string | null = null): StepRunner {
  const x: StepRunner = {
    steps: [],
    note: () => {},
    skip: () => {},
    async step(label, command) {
      if (command.script === throwOn) throw new Error(`bug in ${label}`);
      const record = { label, ok: true, seconds: 0 };
      x.steps.push(record);
      return { ok: true, code: 0, timedOut: false, result: {}, record };
    },
  };
  return x;
}

const request = ingestRunRequestSchema.parse({ run_id: 1, kind: "nightly", reason: "vitest", santander_fetch: null });
const gates = { dryRun: true, parallelLanes: true, parallelBankSessions: false };

describe("runRequestedRun", () => {
  it("reports the units and tags every step on a clean run", async () => {
    const completion = await runRequestedRun(request, { makeRunner: () => fakeRunner(), gates });
    const parsed = ingestRunCompletionSchema.parse(completion);
    expect(parsed.units?.length).toBeGreaterThan(5);
    expect(parsed.units?.every((u) => u.outcome === "ran")).toBe(true);
    expect(parsed.steps?.length).toBeGreaterThan(0);
    expect(parsed.steps?.every((s) => s.unit !== undefined)).toBe(true);
  });

  it("still sends its report when Lider's file is broken, without that bank's state", async () => {
    const file = path.join(dir, "lider-fetch.json");
    fs.writeFileSync(file, "{");
    try {
      for (const throwOn of [null, "import:cfraser-inbox"]) {
        const completion = ingestRunCompletionSchema.parse(await runRequestedRun(request, { makeRunner: () => fakeRunner(throwOn), gates }));
        expect(completion.lider_state).toBeNull();
        expect(completion.steps!.length).toBeGreaterThan(0);
      }
    } finally {
      fs.rmSync(file);
    }
  });

  it("states the installation's switches, and names the source of each step a switch left out", async () => {
    const none = await runRequestedRun(request, { makeRunner: () => fakeRunner(), gates: { ...gates, dryRun: false } });
    expect(none.source_switches).toBeUndefined();
    saveSetupConfig({ version: 1, sources: { mail: { enabled: true }, "afp-uno": { enabled: false } } });
    try {
      const completion = ingestRunCompletionSchema.parse(await runRequestedRun(request, { makeRunner: () => fakeRunner(), gates: { ...gates, dryRun: false } }));
      // A source the file does not name is off, like one answered no.
      expect(completion.source_switches).toEqual(Object.fromEntries(SOURCE_IDS.map((s) => [s, s === "mail"])));
      const skips = (completion.units ?? []).flatMap((u) => (u.skipped ?? []).map((k) => ({ unit: u.id, ...k })));
      expect(skips).toContainEqual({ unit: "santander-session", label: expect.any(String), reason: "santander is not set up yet (npm run setup)", source: "santander" });
      // A skip by any other gate names no source.
      expect(skips.some((k) => k.source === undefined)).toBe(true);
    } finally {
      fs.rmSync(setupConfigPath());
    }
  });

  // The planned shape (sent at once, so the Activity page draws the run in flight) is the
  // completion's units less their outcomes, handed over before any step ran.
  for (const kind of ["nightly", "hourly"] as const) {
    for (const parallelLanes of [true, false]) {
      it(`hands over the ${kind} poll's planned shape before any step (lanes ${parallelLanes ? "on" : "off"})`, async () => {
        const x = fakeRunner();
        const shapes: { units: IngestRunPlannedUnit[]; stepsSoFar: number }[] = [];
        const completion = await runRequestedRun(ingestRunRequestSchema.parse({ ...request, kind }), {
          makeRunner: () => x,
          gates: { ...gates, parallelLanes },
          onShape: (units) => shapes.push({ units, stepsSoFar: x.steps.length }),
        });
        expect(shapes).toHaveLength(1);
        expect(shapes[0]!.stepsSoFar).toBe(0);
        ingestRunShapeSchema.parse({ units: shapes[0]!.units });
        const reported = ingestRunCompletionSchema.parse(completion).units!.map(({ id, label, stage, after }) => ({ id, label, stage, after }));
        expect(shapes[0]!.units).toEqual(reported);
      });
    }
  }

  // Progress: each snapshot is whole and fits the shape; the last one is what the report says, a
  // step's running line gone once it ended.
  for (const throwOn of [null, "import:cfraser-inbox"]) {
    it(`hands over progress snapshots that end as the report does (${throwOn ? "a unit throws" : "clean run"})`, async () => {
      const x = fakeRunner(throwOn);
      let planned: IngestRunPlannedUnit[] = [];
      const snapshots: Omit<IngestRunProgress, "seq">[] = [];
      const completion = await runRequestedRun(request, {
        makeRunner: () => x,
        gates,
        onShape: (units) => (planned = units),
        onProgress: (p) => snapshots.push(structuredClone(p)),
      });
      expect(snapshots.length).toBeGreaterThan(planned.length);
      for (const p of snapshots) {
        const parsed = ingestRunProgressSchema.parse({ seq: 0, ...p });
        expect(ingestRunProgressShapeProblem(parsed, planned)).toBeNull();
      }
      expect(snapshots.some((p) => p.running.length > 0)).toBe(true);
      const last = snapshots.at(-1)!;
      const parsed = ingestRunCompletionSchema.parse(completion);
      expect(last.running).toEqual([]);
      expect(new Map(last.units.map((u) => [u.id, u.state]))).toEqual(
        new Map(parsed.units!.filter((u) => last.units.some((l) => l.id === u.id)).map((u) => [u.id, u.outcome]))
      );
      // Every unit that settled is listed; a unit that never started is listed as not_started.
      expect(last.units).toHaveLength(parsed.units!.length);
      const sorted = (steps: { label: string; unit?: string }[]) => steps.map((s) => `${s.unit}|${s.label}`).sort();
      expect(sorted(last.steps)).toEqual(sorted(parsed.steps!.filter((s) => s.unit !== undefined)));
    });
  }

  it("reports the shape of a run whose poll throws, the crash line outside the units", async () => {
    const completion = await runRequestedRun(request, { makeRunner: () => fakeRunner("import:cfraser-inbox"), gates });
    const parsed = ingestRunCompletionSchema.parse(completion);
    expect(parsed.exit_code).toBe(70);
    const outcome = new Map(parsed.units!.map((u) => [u.id, u.outcome]));
    expect(outcome.get("inbox")).toBe("threw");
    expect([...outcome.values()]).toContain("not_started");
    const last = parsed.steps!.at(-1)!;
    expect([last.label, last.unit]).toEqual(["runner crashed", undefined]);
    expect(parsed.steps!.slice(0, -1).every((s) => s.unit !== undefined)).toBe(true);
  });
});
