import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { ATOMS, atomCommand } from "../runner/atoms.js";
import type { IngestCommand, StepRunner } from "../runner/steps.js";
import { AFC_CERTIFICATE } from "./capture.js";
import { replayScripts, replayStepRunner } from "./replaySteps.js";

let cfraser: string;
beforeEach(() => (cfraser = fs.mkdtempSync(path.join(os.tmpdir(), "nw-replay-steps-"))));
afterEach(() => fs.rmSync(cfraser, { recursive: true, force: true }));

function recorder() {
  const ran: IngestCommand[] = [];
  const real: StepRunner = {
    steps: [],
    note: () => undefined,
    skip: () => undefined,
    step: async (label, command) => {
      ran.push(command);
      return { ok: true, code: 0, timedOut: false, result: {}, record: { label, ok: true, seconds: 0 } };
    },
  };
  return { ran, real };
}

it("answers a fetch with what was staged for it, once, and starts nothing", async () => {
  const { ran, real } = recorder();
  const x = replayStepRunner(real, new Map([["santanderDocs", 4]]), cfraser);
  const command = atomCommand(ATOMS.santanderDocs, "run");
  expect((await x.step("documents", command)).result.staged).toBe(4);
  expect((await x.step("documents", command)).result.staged).toBe(0);
  expect(ran).toEqual([]);
  expect(real.steps.map((s) => s.found)).toEqual([4, 0]);
});

it("runs the product's own command for a parser, an importer and a server task", async () => {
  const { ran, real } = recorder();
  const x = replayStepRunner(real, new Map(), cfraser);
  await x.step("inbox", atomCommand(ATOMS.inbox, "run"));
  await x.step("settle", atomCommand(ATOMS.transferNoticesSettle, "run"));
  await x.step("parameters", atomCommand(ATOMS.previredIndicators, "run"));
  expect(ran.map((c) => [c.script, ...c.args])).toEqual([["import:cfraser-inbox"], ["server-task", "transfer_notices_settle"], ["import:previred-indicators", "--no-fetch"]]);
});

it("imports the AFC's kept certificate with its cartolas, and leaves the step out without one", async () => {
  const { ran, real } = recorder();
  const x = replayStepRunner(real, new Map(), cfraser);
  const command = atomCommand(ATOMS.afc, "apply", "--expect=2025-01");
  expect((await x.step("AFC", command)).skipped).toBe(true);
  const cartola = path.join(cfraser, "afc-certs", "cartolas", "2025-01-01 1.pdf");
  fs.mkdirSync(path.dirname(cartola), { recursive: true });
  fs.writeFileSync(cartola, "x");
  fs.writeFileSync(path.join(cfraser, "afc-certs", AFC_CERTIFICATE), "x");
  await x.step("AFC", command);
  expect([ran[0]!.script, ...ran[0]!.args]).toEqual(["import:afc-cert", `--cert=${path.join(cfraser, "afc-certs", AFC_CERTIFICATE)}`, `--cartola=${cartola}`, "--apply"]);
});

it("never starts a step only a site can answer, and counts it as its unit's", async () => {
  const { ran, real } = recorder();
  const x = replayStepRunner(real, new Map(), cfraser);
  expect((await x.step("positions", atomCommand(ATOMS.fintualPositions, "apply"))).skipped).toBe(true);
  expect(ran).toEqual([]);
  expect(real.steps.map((s) => [s.label, s.ok])).toEqual([["positions", true]]);
});

it("loads the replay's preload before a TypeScript command only", () => {
  expect(replayScripts({ a: "tsx --import ./x.ts src/a.ts", b: "python/.venv/bin/python python/b.py" })).toEqual({
    a: "tsx --import ./src/documentReplay/stepPreload.ts --import ./x.ts src/a.ts",
    b: "python/.venv/bin/python python/b.py",
  });
});
