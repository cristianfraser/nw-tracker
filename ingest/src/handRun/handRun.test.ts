import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ingestHandRunReportSchema } from "nw-tracker-contracts";
import { ALL_ATOMS, type Atom } from "../runner/atoms.js";
import { readIngestScripts } from "../runner/steps.js";
import { reportKeyedNotices, reportStepResult, STEP_RESULT_ENV } from "../stepResult.js";
import { handRunAtoms, handRunIsDry, handRunReport, handRunSwitchedOff, newHandRunResultFile } from "./handRun.js";

const atom = (id: string, script: string, firstArg: string | null, source?: Atom["source"]): Atom =>
  ({ id, script, resource: "server", timeoutMs: 1, needs: [], provides: [], ...(source ? { source } : {}), forms: { daily: { polls: ["daily"], label: id, args: firstArg ? [firstArg] : [] } } }) satisfies Atom;

describe("a command run by hand", () => {
  const files: string[] = [];
  afterEach(() => {
    for (const f of files.splice(0)) fs.rmSync(path.dirname(f), { recursive: true, force: true });
  });

  it("is the atoms of its script, narrowed by its first argument when the script serves several", () => {
    const atoms = [atom("a", "fetch:a", null), atom("t1", "server-task", "one"), atom("t2", "server-task", "two")];
    expect(handRunAtoms("fetch:a", ["--dry-run"], atoms).map((a) => a.id)).toEqual(["a"]);
    expect(handRunAtoms("server-task", ["--dry-run", "two"], atoms).map((a) => a.id)).toEqual(["t2"]);
    expect(handRunAtoms("server-task", [], atoms).map((a) => a.id)).toEqual(["t1", "t2"]);
    expect(handRunAtoms("setup", [], atoms)).toEqual([]);
  });

  it("is left out only when every atom it could be is switched off", () => {
    const a = atom("a", "x", null, "afc");
    const b = atom("b", "x", null, "racional");
    const off = (ids: string[]) => (x: Atom) => (ids.includes(x.id) ? `${x.source} is switched off (npm run setup)` : null);
    expect(handRunSwitchedOff([a], off(["a"]))).toBe("afc is switched off (npm run setup)");
    expect(handRunSwitchedOff([a, b], off(["a"]))).toBeNull();
    expect(handRunSwitchedOff([a, b], off(["a", "b"]))).toBe("afc is switched off (npm run setup)");
    expect(handRunSwitchedOff([], off([]))).toBeNull();
  });

  it("is dry without --apply where only --apply writes, and so reports nothing", () => {
    const dry = (script: string, ...args: string[]) => handRunIsDry(args, handRunAtoms(script, args));
    expect(dry("fetch:buda")).toBe(true);
    expect(dry("import:buda-history")).toBe(true);
    expect(dry("fetch:buda", "--apply")).toBe(false);
    expect(dry("import:afc-cartolas")).toBe(true);
    expect(dry("import:afc-cartolas", "--apply")).toBe(false);
    expect(dry("import:santander-movements", "--dry-run")).toBe(true);
    // A command with no --apply writes by itself.
    expect(dry("import:santander-movements")).toBe(false);
    expect(dry("fetch:racional")).toBe(false);
  });

  it("reports itself as one step with what the command and its children reported", () => {
    const file = newHandRunResultFile();
    files.push(file);
    const env = { [STEP_RESULT_ENV]: file };
    reportStepResult({ problems: ["a cartola was refused"] }, env);
    reportKeyedNotices("inbox-pdf-unplaced", [{ subject: "ab12", text: "DOC.pdf: no rule places it" }], env);
    const report = handRunReport({ script: "import:cfraser-inbox", startedAt: new Date("2036-01-01T10:00:00Z"), finishedAt: new Date("2036-01-01T10:00:42Z"), exitCode: 1, dryRun: false, resultFile: file });
    expect(ingestHandRunReportSchema.parse(report)).toEqual(report);
    expect(report.steps).toEqual([
      {
        label: "import:cfraser-inbox",
        ok: false,
        seconds: 42,
        problems: ["a cartola was refused"],
        keyed_notices: { families: ["inbox-pdf-unplaced"], notices: [{ key: "ingest-notice:inbox-pdf-unplaced:ab12", text: "DOC.pdf: no rule places it" }] },
      },
    ]);
  });

  it("keeps the subjects a scoped judgment looked at", () => {
    const file = newHandRunResultFile();
    files.push(file);
    reportKeyedNotices("lider-card-listing", [], { [STEP_RESULT_ENV]: file }, { subjectPrefixes: ["1234-"] });
    const report = handRunReport({ script: "import:lider-movements", startedAt: new Date("2036-01-01T10:00:00Z"), finishedAt: new Date("2036-01-01T10:00:01Z"), exitCode: 0, dryRun: false, resultFile: file });
    expect(report.steps[0]!.keyed_notices).toEqual({ families: ["lider-card-listing"], scopes: [{ family: "lider-card-listing", subject_prefixes: ["1234-"] }], notices: [] });
  });

  it("reports no step when a switch left the command out", () => {
    const report = handRunReport({ script: "fetch:afc", startedAt: new Date("2036-01-01T10:00:00Z"), finishedAt: new Date("2036-01-01T10:00:00Z"), exitCode: 0, dryRun: false, resultFile: null });
    expect(report.steps).toEqual([]);
    expect(ingestHandRunReportSchema.parse(report)).toEqual(report);
  });

  it("every atom's tsx script loads the hand-run preload", () => {
    const scripts = readIngestScripts(path.join(import.meta.dirname, "..", ".."));
    const missing = [...new Set(ALL_ATOMS.map((a) => a.script))].filter((name) => /^tsx /.test(scripts[name] ?? "") && !scripts[name]!.startsWith("tsx --import ./src/handRun/preload.ts "));
    expect(missing).toEqual([]);
  });
});
