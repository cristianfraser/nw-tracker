import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ALL_ATOMS, ATOMS, type Poll } from "./atoms.js";

const scripts = JSON.parse(fs.readFileSync(path.join(__dirname, "../../package.json"), "utf8")).scripts as Record<string, string>;

describe("the atom registry", () => {
  it("names a script of ingest/package.json for every atom", () => {
    for (const atom of ALL_ATOMS) expect(scripts[atom.script], `${atom.id}: ${atom.script}`).toBeDefined();
  });

  it("has unique atom ids and a limit for each", () => {
    expect(new Set(ALL_ATOMS.map((a) => a.id)).size).toBe(ALL_ATOMS.length);
    for (const atom of ALL_ATOMS) expect(atom.timeoutMs, atom.id).toBeGreaterThan(0);
  });

  it.each(["hourly", "daily"] as Poll[])("records every step of the %s poll under its own label", (poll) => {
    const labels: string[] = [];
    for (const atom of ALL_ATOMS) {
      for (const f of Object.values(atom.forms)) if (f.polls.includes(poll)) labels.push(f.label);
    }
    expect(labels.length).toBeGreaterThan(0);
    expect(labels.filter((l, i) => labels.indexOf(l) !== i)).toEqual([]);
  });

  it("keeps the time limit of each class of step", () => {
    expect(ATOMS.santanderSession.timeoutMs).toBe(ATOMS.liderSession.timeoutMs);
    expect(ATOMS.inbox.timeoutMs).toBeGreaterThan(ATOMS.santanderSession.timeoutMs);
    expect(ATOMS.ccBankCupoCheck.timeoutMs).toBeLessThan(ATOMS.transferMails.timeoutMs);
  });
});
