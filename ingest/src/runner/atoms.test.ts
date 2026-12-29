import fs from "node:fs";
import path from "node:path";
import { LABELS_JUDGING_LESS, MAIL_HISTORY_STEP_LABELS, type IngestPollKind } from "nw-tracker-contracts";
import { describe, expect, it } from "vitest";
import { ALL_ATOMS, ATOMS, atomCommand, type Poll } from "./atoms.js";
import { exclusiveLockKey } from "./lanes.js";
import { MAIL_STEP_TIMEOUT_MS } from "./stepTimeouts.js";

const scripts = JSON.parse(fs.readFileSync(path.join(__dirname, "../../package.json"), "utf8")).scripts as Record<string, string>;

describe("the atom registry", () => {
  it("names a script of ingest/package.json for every atom", () => {
    for (const atom of ALL_ATOMS) expect(scripts[atom.script], `${atom.id}: ${atom.script}`).toBeDefined();
  });

  it("has unique atom ids and a limit for each", () => {
    expect(new Set(ALL_ATOMS.map((a) => a.id)).size).toBe(ALL_ATOMS.length);
    for (const atom of ALL_ATOMS) expect(atom.timeoutMs, atom.id).toBeGreaterThan(0);
  });

  it.each(["hourly", "daily", "mail"] as Poll[])("records every step of the %s poll under its own label", (poll) => {
    const labels: string[] = [];
    for (const atom of ALL_ATOMS) {
      for (const f of Object.values(atom.forms)) if (f.polls.includes(poll)) labels.push(f.label);
    }
    expect(labels.length).toBeGreaterThan(0);
    expect(labels.filter((l, i) => labels.indexOf(l) !== i)).toEqual([]);
  });

  it("runs a label the polls share with the same arguments in each, but for those said to judge less", () => {
    const kind: Record<Poll, IngestPollKind> = { hourly: "hourly", daily: "nightly", mail: "mail" };
    const byLabel = new Map<string, Map<string, Set<IngestPollKind>>>();
    for (const atom of ALL_ATOMS) {
      for (const f of Object.values(atom.forms)) {
        if (f.args.includes("--dry-run")) continue;
        const byCommand = byLabel.get(f.label) ?? new Map<string, Set<IngestPollKind>>();
        byLabel.set(f.label, byCommand);
        const command = [atom.script, ...f.args].join(" ");
        byCommand.set(command, new Set([...(byCommand.get(command) ?? []), ...f.polls.map((p) => kind[p])]));
      }
    }
    // A step's pass in one poll ends its failure in another (`stepPassCovers`): only where it is the same check.
    const differing = [...byLabel].filter(([, commands]) => commands.size > 1);
    expect(differing.map(([label]) => label)).toEqual(Object.keys(LABELS_JUDGING_LESS));
    for (const [label, commands] of differing) {
      const less = [...commands].filter(([command]) => command.includes("--no-alarms")).flatMap(([, polls]) => [...polls]);
      expect(less.sort(), label).toEqual([...LABELS_JUDGING_LESS[label]!].sort());
    }
  });

  it("makes the promotions and goals reads quiet: their commands carry the failure kind, no other atom's does", () => {
    expect(atomCommand(ATOMS.santanderPromos, "run").failure).toBe("log");
    expect(atomCommand(ATOMS.santanderPromos, "dry").args).toEqual(["--dry-run"]);
    expect(ALL_ATOMS.filter((a) => a.failure).map((a) => a.id)).toEqual(["fintual-goals", "santander-promos"]);
    // A browser window: it queues behind the bank sessions for the shared lock.
    expect(exclusiveLockKey(ATOMS.santanderPromos.resource, false)).toBe(exclusiveLockKey(ATOMS.liderSession.resource, false));
  });

  it("lists every step of the daily poll that reads a mailbox's history", () => {
    const readers = ALL_ATOMS.filter((a) => a.resource === "gmail" && a.timeoutMs === MAIL_STEP_TIMEOUT_MS);
    const labels = readers.flatMap((a) => (a.forms.run?.polls.includes("daily") ? [a.forms.run.label] : []));
    expect(labels).toHaveLength(readers.length);
    expect([...MAIL_HISTORY_STEP_LABELS].sort()).toEqual(labels.sort());
  });

  it("keeps the time limit of each class of step", () => {
    expect(ATOMS.santanderSession.timeoutMs).toBe(ATOMS.liderSession.timeoutMs);
    expect(ATOMS.inbox.timeoutMs).toBeGreaterThan(ATOMS.santanderSession.timeoutMs);
    expect(ATOMS.ccBankCupoCheck.timeoutMs).toBeLessThan(ATOMS.transferMails.timeoutMs);
  });
});
