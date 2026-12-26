import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { runMailPoll } from "../runner/mailPoll.js";
import { fakeRunner } from "../runner/testRunner.js";
import { lenderSkip, saveSetupConfig, setupConfigPath } from "../setup/setupConfig.js";
import {
  MAIL_ATOM_FLOOR_AHEAD_MINUTES,
  MAIL_ATOM_FLOOR_MINUTES,
  MAIL_ATOM_RETRY_MINUTES,
  currentDueAtoms,
  dueAtoms,
  emptyMailDueState,
  mailDueStateFile,
  markAtomRan,
  noteMatches,
  readMailDueState,
  recordMailRunOutcomes,
  runStartDueAtoms,
  writeMailDueState,
} from "./dueState.js";

const NOW = new Date("2026-12-20T15:00:00.000Z");
const minutesAgo = (m: number) => new Date(NOW.getTime() - m * 60_000).toISOString();

let dir: string;
let saved: string | undefined;
beforeAll(() => {
  saved = process.env.CFRASER_CSV_DIR;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "mail-due-"));
});
afterAll(() => {
  if (saved === undefined) delete process.env.CFRASER_CSV_DIR;
  else process.env.CFRASER_CSV_DIR = saved;
  fs.rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  process.env.CFRASER_CSV_DIR = path.join(dir, String(Math.random()));
});

describe("dueAtoms", () => {
  it("is due at the floor and not a minute before", () => {
    const state = { ...emptyMailDueState(), last_ok: { "santander-docs": minutesAgo(MAIL_ATOM_FLOOR_MINUTES - 1), "broker-fetch": minutesAgo(MAIL_ATOM_FLOOR_MINUTES) } };
    const due = dueAtoms(state, NOW, ["santander-docs", "broker-fetch"]);
    expect(due).toEqual([{ atom: "broker-fetch", reason: "last good run 60 min ago" }]);
  });

  it("is due when it never ran, or when new mail matched", () => {
    const state = noteMatches({ ...emptyMailDueState(), last_ok: { "santander-docs": minutesAgo(1) } }, new Map([["santander-docs", ["a@x 4", "a@x 5", "a@x 4"]]]), NOW);
    expect(dueAtoms(state, NOW, ["santander-docs", "lider-boletas"])).toEqual([
      { atom: "santander-docs", reason: "new mail (2)" },
      { atom: "lider-boletas", reason: "never completed in the mail poll" },
    ]);
  });
});

describe("markAtomRan", () => {
  const matched = noteMatches(emptyMailDueState(), new Map([["santander-docs", ["a@x 7"]]]), NOW);

  it("a good run clears the matches and records the run", () => {
    const after = markAtomRan(matched, "santander-docs", true, NOW);
    expect(after.matched["santander-docs"]).toBeUndefined();
    expect(after.last_ok["santander-docs"]).toBe(NOW.toISOString());
    expect(after.handled["santander-docs"]).toEqual([{ mail: "a@x 7", at: NOW.toISOString() }]);
    expect(dueAtoms(after, NOW, ["santander-docs"])).toEqual([]);
  });

  it("a failed run keeps its mail and holds the command back, then it is due again", () => {
    const failed = markAtomRan(matched, "santander-docs", false, NOW);
    expect(failed.matched).toEqual(matched.matched);
    const at = (m: number) => new Date(NOW.getTime() + m * 60_000);
    expect(dueAtoms(failed, at(2), ["santander-docs"])).toEqual([]);
    expect(dueAtoms(failed, at(MAIL_ATOM_RETRY_MINUTES - 1), ["santander-docs"])).toEqual([]);
    expect(dueAtoms(failed, at(MAIL_ATOM_RETRY_MINUTES), ["santander-docs"])).toEqual([{ atom: "santander-docs", reason: "new mail (1)" }]);
    // A good run afterwards lifts the hold.
    const recovered = markAtomRan(failed, "santander-docs", true, at(MAIL_ATOM_RETRY_MINUTES));
    expect(recovered.failed_at["santander-docs"]).toBeUndefined();
  });

  it("a good run whose first read of an inbox is not over leaves the command due at once", () => {
    const after = markAtomRan(markAtomRan(matched, "santander-docs", true, NOW), "santander-docs", true, NOW, true);
    expect(after.last_ok["santander-docs"]).toBeUndefined();
    expect(dueAtoms(after, NOW, ["santander-docs"])).toEqual([{ atom: "santander-docs", reason: "never completed in the mail poll" }]);
  });

  it("forgets handled mail after the memory window", () => {
    const after = markAtomRan(markAtomRan(matched, "santander-docs", true, NOW), "santander-docs", true, new Date(NOW.getTime() + 21 * 60_000));
    expect(after.handled["santander-docs"]).toEqual([]);
  });
});

describe("a run's start", () => {
  it("takes the commands whose floor falls due within the look-ahead, the probe only those due now", () => {
    const soon = minutesAgo(MAIL_ATOM_FLOOR_MINUTES - MAIL_ATOM_FLOOR_AHEAD_MINUTES);
    const later = minutesAgo(MAIL_ATOM_FLOOR_MINUTES - MAIL_ATOM_FLOOR_AHEAD_MINUTES - 1);
    const state = { ...emptyMailDueState(), last_ok: { "santander-docs": soon, "broker-fetch": later } };
    expect(dueAtoms(state, NOW, ["santander-docs", "broker-fetch"])).toEqual([]);
    expect(dueAtoms(state, NOW, ["santander-docs", "broker-fetch"], MAIL_ATOM_FLOOR_AHEAD_MINUTES).map((d) => d.atom)).toEqual(["santander-docs"]);
    writeMailDueState(state);
    expect(runStartDueAtoms(NOW).map((d) => d.atom)).toContain("santander-docs");
    expect(currentDueAtoms(NOW).map((d) => d.atom)).not.toContain("santander-docs");
  });
});

describe("noteMatches", () => {
  it("merges and dedupes mail and keeps the earliest since", () => {
    const first = noteMatches(emptyMailDueState(), new Map([["broker-fetch", ["a@x 9", "a@x 3"]]]), NOW);
    const later = new Date(NOW.getTime() + 120_000);
    const second = noteMatches(first, new Map([["broker-fetch", ["a@x 3", "a@x 11"]]]), later);
    expect(second.matched["broker-fetch"]).toEqual({ since: NOW.toISOString(), mails: ["a@x 9", "a@x 3", "a@x 11"] });
  });
});

describe("state file", () => {
  it("a missing file is the empty state", () => {
    expect(readMailDueState()).toEqual(emptyMailDueState());
  });

  it("the one-inbox state of version 1 reads as empty, so every command is due once", () => {
    writeMailDueState(emptyMailDueState());
    fs.writeFileSync(mailDueStateFile(), JSON.stringify({ version: 1, uid_validity: "1", through_uid: 9 }));
    expect(readMailDueState()).toEqual(emptyMailDueState());
  });

  it("round-trips, leaving no temp file", () => {
    const state = noteMatches(emptyMailDueState(), new Map([["utility-bills", ["a@x 2"]]]), NOW);
    writeMailDueState(state);
    expect(readMailDueState()).toEqual(state);
    expect(fs.readdirSync(path.dirname(mailDueStateFile()))).toEqual(["probe.json"]);
  });

  it("a corrupt file throws", () => {
    writeMailDueState(emptyMailDueState());
    fs.writeFileSync(mailDueStateFile(), "{not json");
    expect(() => readMailDueState()).toThrow(/probe\.json/);
    fs.writeFileSync(mailDueStateFile(), JSON.stringify({ version: 2 }));
    expect(() => readMailDueState()).toThrow(/probe\.json/);
  });

  it("the runner's outcomes are recorded: a good command is done, a failed one waits its hold", () => {
    recordMailRunOutcomes([{ atom: "santander-docs", ok: true }, { atom: "lider-boletas", ok: false }], NOW);
    const due = currentDueAtoms(NOW).map((d) => d.atom);
    expect(due).not.toContain("lider-boletas");
    expect(due).not.toContain("santander-docs");
    expect(currentDueAtoms(new Date(NOW.getTime() + MAIL_ATOM_RETRY_MINUTES * 60_000)).map((d) => d.atom)).toContain("lider-boletas");
  });
});

describe("what an install leaves out", () => {
  /** Run everything offered, as the mail poll does: its outcomes are what the next probe reads. */
  async function pollOnce(): Promise<string[]> {
    const offered = currentDueAtoms(NOW);
    const lenderMailsSkip = lenderSkip("metlife");
    await runMailPoll(fakeRunner().x, {
      dryRun: false,
      due: new Map(offered.map((d) => [d.atom, d.reason])),
      ...(lenderMailsSkip ? { lenderMailsSkip } : {}),
      brokersWithMailsWaiting: () => new Set(),
      recordOutcomes: (outcomes) => recordMailRunOutcomes(outcomes, NOW),
      lanes: { parallel: false, parallelBankSessions: false },
    });
    return offered.map((d) => d.atom);
  }

  it.each([
    ["no mortgage", { mortgage: { lender: "none" as const } }, false],
    ["the mortgage question unanswered", {}, true],
  ])("%s: every command offered runs, so none stays due", async (_case, answer, readsLender) => {
    fs.mkdirSync(path.dirname(setupConfigPath()), { recursive: true });
    saveSetupConfig({ version: 1, sources: {}, ...answer });
    // New lender mail does not make a command that is left out due either.
    writeMailDueState(noteMatches(emptyMailDueState(), new Map([["metlife-receipts", ["a@x 1"]]]), NOW));
    const offered = await pollOnce();
    expect(offered.includes("metlife-receipts")).toBe(readsLender);
    expect(offered.includes("mortgage-simulations")).toBe(readsLender);
    expect(currentDueAtoms(NOW)).toEqual([]);
    expect(runStartDueAtoms(NOW)).toEqual([]);
  });
});
