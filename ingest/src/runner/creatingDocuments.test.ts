import { describe, expect, it } from "vitest";
import type { StepResult } from "../stepResult.js";
import { ATOMS } from "./atoms.js";
import { FIRST_READ_MAX_MS, fetchCreatingDocuments } from "./molecules.js";
import { runSourcesPoll, type SourcesPollOptions } from "./sourcesPoll.js";
import { fakeRunner } from "./testRunner.js";

/** The bank's data against the documents that create its accounts: one poll from an empty install brings both in. */

const FULL: Extract<SourcesPollOptions, { profile: "full" }> = {
  profile: "full",
  dryRun: false,
  afpUnoFetch: null,
  afcFetch: null,
  payslips: null,
  metlifeRead: null,
  recordLiderFetch: () => {},
  lanes: { parallel: false, parallelBankSessions: false },
};
const REGULAR: Extract<SourcesPollOptions, { profile: "regular" }> = {
  profile: "regular",
  dryRun: false,
  santanderFetch: { mode: "balance-poll", reason: "the hour's poll" },
  santanderVeto: () => null,
  groceryInboxCount: () => 0,
  metlifeRead: null,
  liderFetch: null,
  liderVeto: () => null,
  santanderPromosFetch: null,
  recordLiderFetch: () => {},
  lanes: { parallel: false, parallelBankSessions: false },
};

const MOVEMENTS = "import:santander-movements";
const USD = "import:checking-usd-movements";
const WAIT = "--wait-for-account";
const WAITING: StepResult = { waiting_for_account: true };
const ofBank = (calls: string[]) => calls.filter((c) => /^(fetch:santander-docs|import:cfraser-inbox|import:santander-movements|import:checking-usd-movements)/.test(c));

describe("a full poll from an empty install", () => {
  it("ends the first read of the bank's documents before the inbox pipeline and the bank's own data", async () => {
    const { x, calls } = fakeRunner({ "fetch:santander-docs": [{ first_read: { done: 96, total: 121 } }, { first_read: { done: 121, total: 121 } }] });
    await runSourcesPoll(x, FULL);
    expect(ofBank(calls)).toEqual(["fetch:santander-docs", "fetch:santander-docs", "import:cfraser-inbox", `${MOVEMENTS} ${WAIT}`, `${USD} ${WAIT}`]);
  });

  it("tries an import that waits for its account once more, after the documents, under its own label", async () => {
    const { x, calls } = fakeRunner({ [USD]: [WAITING, { inserted: 1 }] });
    await runSourcesPoll(x, FULL);
    expect(ofBank(calls)).toEqual([
      "fetch:santander-docs",
      "import:cfraser-inbox",
      `${MOVEMENTS} ${WAIT}`,
      `${USD} ${WAIT}`,
      "fetch:santander-docs",
      "import:cfraser-inbox",
      `${USD} ${WAIT}`,
    ]);
    expect(x.steps.filter((s) => s.label === "Santander USD movements")).toHaveLength(2);
  });

  it("does not try a third time, and what still waits is no failed step", async () => {
    const { x, calls } = fakeRunner({ [MOVEMENTS]: WAITING });
    await runSourcesPoll(x, FULL);
    expect(calls.filter((c) => c.startsWith(MOVEMENTS))).toEqual([`${MOVEMENTS} ${WAIT}`, `${MOVEMENTS} ${WAIT}`]);
    expect(x.steps.filter((s) => !s.ok)).toEqual([]);
  });
});

describe("a regular poll", () => {
  it("imports the documents the mail poll staged, then the waiting listing, before what reads the card lines", async () => {
    const { x, calls } = fakeRunner({ "fetch:santander": { fetch: ["card-movements"] }, [MOVEMENTS]: [WAITING, {}] });
    await runSourcesPoll(x, REGULAR);
    expect(calls.slice(1, 5)).toEqual([`${MOVEMENTS} ${WAIT}`, "import:cfraser-inbox", `${MOVEMENTS} ${WAIT}`, "server-task cc_payment_mirrors"]);
  });
});

describe("fetchCreatingDocuments", () => {
  const read = (done: number): StepResult => ({ first_read: { done, total: 121 } });

  it("runs once when no first read is under way, and stops at a failure, at a run that reads no further and at the time limit", async () => {
    const times = async (results: StepResult[], opts: { failing?: string[]; now?: () => number } = {}) => {
      const { x, calls } = fakeRunner({ "fetch:santander-docs": results }, opts.failing);
      await fetchCreatingDocuments(x, ATOMS.santanderDocs, opts.now);
      return calls.length;
    };
    expect(await times([{ staged: 3 }])).toBe(1);
    expect(await times([read(40), read(80), read(121)])).toBe(3);
    expect(await times([read(40)], { failing: ["fetch:santander-docs"] })).toBe(1);
    expect(await times([read(40), read(40), read(80)])).toBe(2);
    let clock = 0;
    expect(await times([read(1), read(2), read(3), read(4)], { now: () => (clock += FIRST_READ_MAX_MS / 2) })).toBe(2);
  });
});
