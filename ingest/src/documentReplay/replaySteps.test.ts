import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { IngestRunUnit } from "nw-tracker-contracts";
import { ATOMS, atomCommand, runAtom } from "../runner/atoms.js";
import { LanePlan } from "../runner/lanes.js";
import type { IngestCommand, StepRunner } from "../runner/steps.js";
import { replayScripts, replayStepRunner } from "./replaySteps.js";

let cfraser: string;
beforeEach(() => (cfraser = fs.mkdtempSync(path.join(os.tmpdir(), "nw-replay-steps-"))));
afterEach(() => fs.rmSync(cfraser, { recursive: true, force: true }));

function recorder() {
  const ran: IngestCommand[] = [];
  const skips: string[] = [];
  const real: StepRunner = {
    steps: [],
    note: () => undefined,
    skip: (label) => void skips.push(label),
    step: async (label, command) => {
      ran.push(command);
      return { ok: true, code: 0, timedOut: false, result: {}, record: { label, ok: true, seconds: 0 } };
    },
  };
  return { ran, skips, real };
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

it("sends what a site's reader kept with the run's own arguments, and leaves out one that kept nothing", async () => {
  const { ran, skips, real } = recorder();
  const x = replayStepRunner(real, new Map(), cfraser);
  const keep = (rel: string) => {
    fs.mkdirSync(path.dirname(path.join(cfraser, rel)), { recursive: true });
    fs.writeFileSync(path.join(cfraser, rel), "x");
  };
  const steps = [
    ["afc", atomCommand(ATOMS.afc, "apply", "--expect=2025-01"), "afc-certs/cotizaciones-latest.pdf"],
    ["afp", atomCommand(ATOMS.afpUno, "apply"), "afp-uno-readings/account-2025-05-13T02-30-00-000Z.jsonl"],
    ["metlife", atomCommand(ATOMS.metlifeRead, "quote"), "metlife-readings/read-2025-05-13T02-30-00/credits.json"],
    ["positions", atomCommand(ATOMS.fintualPositions, "apply"), "fintual-readings/positions-2025-05-13T02-30-00-000Z.jsonl"],
    ["goals", atomCommand(ATOMS.fintualGoals, "apply"), "fintual-readings/goals-2025-05-13T02-30-00-000Z.jsonl"],
    ["wallet", atomCommand(ATOMS.fintualWallet, "apply"), "fintual-readings/wallet-balance-2025-05-13T02-30-00-000Z.jsonl"],
    ["buda", atomCommand(ATOMS.budaApi, "apply"), "buda-readings/account-2025-05-13T02-30-00-000Z.jsonl"],
    ["catalog", atomCommand(ATOMS.fintualCatalog, "run"), "fintual-readings/catalog-2025-05-13T02-30-00-000Z.jsonl"],
  ] as const;
  // Certificates alone are nothing to send.
  keep("afp-uno-certs/2025-05-12-cotizaciones.pdf");
  for (const [label, command] of steps) expect((await x.step(label, command)).skipped).toContain("no reading");
  expect([ran, skips]).toEqual([[], steps.map(([label]) => label)]);
  for (const [label, command, file] of steps) {
    keep(file);
    expect((await x.step(label, command)).skipped).toBeUndefined();
    expect(ran.at(-1)).toEqual({ ...command, args: [...command.args, "--stored"] });
  }
  expect(ran).toHaveLength(steps.length);
});

it("reports a step only a site can answer as a skip of its unit, never as a step", async () => {
  const { ran, skips, real } = recorder();
  const units: IngestRunUnit[] = [];
  const plan = new LanePlan(replayStepRunner(real, new Map(), cfraser), { parallel: true, parallelBankSessions: false }, { sink: units, describe: { a: { label: "A", stage: "feeds", after: [] } } });
  plan.unit("a", [], async (x) => void (await runAtom(x, ATOMS.trackShipments, "run")));
  await plan.finish();
  expect([ran, real.steps, skips.length]).toEqual([[], [], 1]);
  expect(units[0]?.skipped).toEqual([{ label: skips[0], reason: expect.stringContaining("document replay: ") }]);
});

it("loads the replay's preload before a TypeScript command only", () => {
  expect(replayScripts({ a: "tsx --import ./x.ts src/a.ts", b: "python/.venv/bin/python python/b.py" })).toEqual({
    a: "tsx --import ./src/documentReplay/stepPreload.ts --import ./x.ts src/a.ts",
    b: "python/.venv/bin/python python/b.py",
  });
});
