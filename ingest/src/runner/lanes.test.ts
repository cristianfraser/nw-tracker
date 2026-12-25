import { DAILY_POLL_UNITS, HOURLY_POLL_UNITS, MAIL_POLL_UNITS, ingestRunShapeProblem, type IngestRunUnit } from "nw-tracker-contracts";
import { describe, expect, it } from "vitest";
import type { StepResult } from "../stepResult.js";
import { ALL_ATOMS, type Atom, type Poll } from "./atoms.js";
import { runSourcesPoll, type SourcesPollOptions } from "./sourcesPoll.js";
import { runMailPoll, type MailPollOptions } from "./mailPoll.js";
import { LanePlan, type LaneOptions } from "./lanes.js";
import { runStepRecord, skipLine, type IngestCommand, type StepRunner } from "./steps.js";

type HourlyPollOptions = Extract<SourcesPollOptions, { profile: "regular" }>;
type DailyPollOptions = Extract<SourcesPollOptions, { profile: "full" }>;

/**
 * The polls' lanes, run by a fake runner whose steps take a controllable time: each step's start
 * and end land on one logical clock, so «finished before it started» and «overlapped» are exact.
 */

type Event = { label: string; key: string; resource: IngestCommand["resource"]; start: number; end: number };

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A seeded generator (LCG): the same seed, the same step times. */
function seeded(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

function keyOf(command: IngestCommand): string {
  return command.script === "server-task" ? `server-task ${command.args[0]}` : command.script;
}

function timedRunner(results: Record<string, StepResult>, duration: (key: string) => number, failing: readonly string[] = []) {
  const events: Event[] = [];
  const notes: string[] = [];
  let clock = 0;
  const x: StepRunner = {
    steps: [],
    note: (m) => void notes.push(m),
    skip: (label, reason) => void notes.push(skipLine(label, reason)),
    async step(label, command) {
      const key = keyOf(command);
      const ev: Event = { label, key, resource: command.resource, start: ++clock, end: Infinity };
      events.push(ev);
      await sleep(duration(key));
      ev.end = ++clock;
      const ok = !failing.includes(key);
      const record = runStepRecord(label, ok, 0, results[key] ?? {});
      x.steps.push(record);
      return { ok, code: ok ? 0 : 1, timedOut: false, result: results[key] ?? {}, record };
    },
  };
  return { x, events, notes };
}

const overlaps = (a: Event, b: Event) => a.start < b.end && b.start < a.end;

const OFF: LaneOptions = { parallel: false, parallelBankSessions: false };
const ON: LaneOptions = { parallel: true, parallelBankSessions: false };

// Every gate open, so every unit has steps to order.
const HOURLY_RESULTS: Record<string, StepResult> = {
  "fetch:santander": { fetch: ["card-movements", "checking-movements", "checking-usd-movements"], differs: true },
  "import:lider-movements": { inserted: 1 },
};
const HOURLY: Omit<HourlyPollOptions, "lanes"> = {
  profile: "regular",
  dryRun: false,
  santanderFetch: { mode: "balance-poll", reason: "hourly" },
  santanderVeto: () => null,
  groceryInboxCount: () => 0,
  metlifeRead: { mode: "quote", reason: "the 11th" },
  liderFetch: { reason: "hourly" },
  liderVeto: () => null,
  recordLiderFetch: () => {},
  santanderPromosFetch: { reason: "the day's read" },
};
const MAIL_RESULTS: Record<string, StepResult> = {
  "fetch:santander-docs": { staged: 1 },
  "fetch:fintual-docs": { staged: 1 },
  "fetch:apple-mail": { staged: 1 },
  "fetch:emails": { staged: 1 },
  "import:racional-emails": { read_brokers: ["racional"] },
  "import:metlife-receipts": { staged: 1 },
};
// Every command due.
const MAIL: Omit<MailPollOptions, "lanes"> = { dryRun: false, manual: true, due: new Map(), brokersWithMailsWaiting: () => new Set(), recordOutcomes: () => {} };
const DAILY_RESULTS: Record<string, StepResult> = {
  "import:racional-emails": { read_brokers: ["racional"] },
  "fetch:afc-cartolas": { staged: 1 },
};
const DAILY: Omit<DailyPollOptions, "lanes"> = {
  profile: "full",
  dryRun: false,
  afpUnoFetch: { reason: "nightly" },
  afcFetch: null,
  payslips: { fetch: true, reason: "the 3rd", period: "2030-09" },
  metlifeRead: { mode: "posted", reason: "receipt" },
  recordLiderFetch: () => {},
};

type Run = { events: Event[]; labels: string[] };

async function hourly(lanes: LaneOptions, duration: (key: string) => number): Promise<Run> {
  const { x, events } = timedRunner(HOURLY_RESULTS, duration);
  await runSourcesPoll(x, { ...HOURLY, lanes });
  return { events, labels: x.steps.map((s) => s.label) };
}

async function mail(lanes: LaneOptions, duration: (key: string) => number): Promise<Run> {
  const { x, events } = timedRunner(MAIL_RESULTS, duration);
  await runMailPoll(x, { ...MAIL, lanes });
  return { events, labels: x.steps.map((s) => s.label) };
}

async function daily(lanes: LaneOptions, duration: (key: string) => number): Promise<Run> {
  const { x, events } = timedRunner(DAILY_RESULTS, duration);
  await runSourcesPoll(x, { ...DAILY, lanes });
  return { events, labels: x.steps.map((s) => s.label) };
}

const POLLS: [Poll, (lanes: LaneOptions, duration: (key: string) => number) => Promise<Run>][] = [
  ["hourly", hourly],
  ["mail", mail],
  ["daily", daily],
];

function atomsByLabel(poll: Poll): Map<string, Atom> {
  const map = new Map<string, Atom>();
  for (const atom of ALL_ATOMS) for (const f of Object.values(atom.forms)) if (f.polls.includes(poll)) map.set(f.label, atom);
  return map;
}

const random = (seed: number) => {
  const next = seeded(seed);
  return () => Math.floor(next() * 6);
};

describe.each(POLLS)("the %s poll in lanes", (poll, run) => {
  it("lists the steps in the order lanes off runs them, whatever finishes first", async () => {
    const off = await run(OFF, () => 0);
    for (const seed of [1, 2, 3, 4, 5]) {
      const on = await run(ON, random(seed));
      expect(on.labels).toEqual(off.labels);
      // Lanes on really overlaps something.
      expect(on.events.some((a) => on.events.some((b) => a !== b && overlaps(a, b)))).toBe(true);
    }
    // Lanes off runs one step at a time, in the listed order.
    const sequential = await run(OFF, random(9));
    expect(sequential.events.map((e) => e.label)).toEqual(off.labels);
    expect(sequential.events.some((a) => sequential.events.some((b) => a !== b && overlaps(a, b)))).toBe(false);
  });

  it("finishes what a step needs before it starts, as the registry declares (needs / provides)", async () => {
    const atoms = atomsByLabel(poll);
    for (const seed of [11, 12, 13, 14, 15, 16]) {
      const { events } = await run(ON, random(seed));
      const order = (await run(OFF, () => 0)).labels;
      const at = (e: Event) => order.indexOf(e.label);
      for (const consumer of events) {
        const c = atoms.get(consumer.label)!;
        expect(c, consumer.label).toBeDefined();
        for (const provider of events) {
          if (at(provider) >= at(consumer)) continue;
          const p = atoms.get(provider.label)!;
          if (p.provides.some((d) => c.needs.includes(d))) {
            expect(provider.end, `${provider.label} before ${consumer.label} (seed ${seed})`).toBeLessThan(consumer.start);
          }
        }
      }
    }
  });

  it("never writes the inbox while the inbox pipeline runs, and holds each exclusive resource once", async () => {
    const atoms = atomsByLabel(poll);
    for (const seed of [21, 22, 23, 24]) {
      const { events } = await run(ON, random(seed));
      const inbox = events.filter((e) => e.resource === "inbox");
      expect(inbox).toHaveLength(1);
      const feeders = events.filter((e) => atoms.get(e.label)!.provides.some((d) => d === "mail-staged" || d === "checking-xlsx"));
      expect(feeders.length).toBeGreaterThan(0);
      for (const f of feeders) expect(f.end, f.label).toBeLessThan(inbox[0]!.start);
      for (const a of events) {
        for (const b of events) {
          if (a === b || a.resource !== b.resource) continue;
          if (a.resource === "inbox" || a.resource?.startsWith("portal:")) expect(overlaps(a, b), `${a.label} / ${b.label}`).toBe(false);
        }
      }
    }
  });

  // The mail poll opens no bank session.
  it.skipIf(poll === "mail")("never overlaps two browser sessions (banks, portals) unless the switch allows it", async () => {
    const browsers = (r: Run) => r.events.filter((e) => e.resource === "santander-session" || e.resource === "lider-session" || e.resource?.startsWith("portal:"));
    const sessions = (r: Run) => r.events.filter((e) => e.resource === "santander-session" || e.resource === "lider-session");
    const slowBanks = (key: string) => (key === "fetch:santander" || key === "fetch:lider-bci" || key.startsWith("fetch:afp") ? 30 : 1);
    const one = await run(ON, slowBanks);
    expect(browsers(one).length).toBeGreaterThanOrEqual(3);
    for (const a of browsers(one)) for (const b of browsers(one)) if (a !== b) expect(overlaps(a, b), `${a.label} / ${b.label}`).toBe(false);
    const serial = sessions(one);
    expect(serial).toHaveLength(2);
    // Santander's session first: Lider waits for it.
    expect(serial.find((e) => e.key === "fetch:santander")!.end).toBeLessThan(serial.find((e) => e.key === "fetch:lider-bci")!.start);
    const both = sessions(await run({ parallel: true, parallelBankSessions: true }, slowBanks));
    expect(overlaps(both[0]!, both[1]!)).toBe(true);
  });

  // Only the daily poll runs mail beside a bank session.
  it.runIf(poll === "daily")("does not hold the mail behind a hung bank session", async () => {
    const hung = (key: string) => (key === "fetch:santander" ? 200 : 1);
    const { events } = await run(ON, hung);
    const session = events.find((e) => e.key === "fetch:santander")!;
    const mail = events.filter((e) => e.resource === "gmail" && e.key.startsWith("fetch:"));
    expect(mail.length).toBeGreaterThan(3);
    for (const m of mail) expect(m.end, m.label).toBeLessThan(session.end);
  });
});

describe("gates read the same values with lanes on", () => {
  type Scenario = { name: string; results?: Record<string, StepResult>; failing?: string[] };
  const hourlyScenarios: (Scenario & { opts: Partial<HourlyPollOptions> })[] = [
    { name: "every gate open", results: HOURLY_RESULTS, opts: {} },
    { name: "a quiet hour", opts: { santanderFetch: null, liderFetch: null, metlifeRead: null, santanderPromosFetch: null, santanderPromosSkip: "read today" } },
    { name: "a dry run", results: HOURLY_RESULTS, opts: { dryRun: true } },
    { name: "Santander vetoed, Lider asked", results: HOURLY_RESULTS, opts: { santanderVeto: () => "latched" } },
    { name: "Lider vetoed", results: HOURLY_RESULTS, opts: { liderVeto: () => "latched" } },
    { name: "a failed Santander session that never got the answer", results: { ...HOURLY_RESULTS, "fetch:santander": {} }, failing: ["fetch:santander"], opts: {} },
    { name: "a failed Lider fetch", results: HOURLY_RESULTS, failing: ["fetch:lider-bci"], opts: {} },
  ];
  it.each(hourlyScenarios)("hourly: $name", async ({ results = {}, failing = [], opts }) => {
    const off = timedRunner(results, () => 0, failing);
    const offResult = await runSourcesPoll(off.x, { ...HOURLY, ...opts, lanes: OFF });
    for (const seed of [41, 42, 43]) {
      const on = timedRunner(results, random(seed), failing);
      expect(await runSourcesPoll(on.x, { ...HOURLY, ...opts, lanes: ON })).toEqual(offResult);
      expect(on.x.steps).toEqual(off.x.steps);
      expect([...on.notes].sort()).toEqual([...off.notes].sort());
    }
  });

  it("hourly: the promotions page opens its Chrome only after both bank sessions ended, even when they may overlap", async () => {
    const slowBanks = (key: string) => (key === "fetch:santander" || key === "fetch:lider-bci" ? 30 : 1);
    for (const lanes of [ON, { parallel: true, parallelBankSessions: true }]) {
      const run = timedRunner(HOURLY_RESULTS, slowBanks);
      await runSourcesPoll(run.x, { ...HOURLY, lanes });
      const promos = run.events.find((e) => e.key === "fetch:santander-promos")!;
      for (const key of ["fetch:santander", "fetch:lider-bci"]) {
        expect(run.events.find((e) => e.key === key)!.end, `${key} (${JSON.stringify(lanes)})`).toBeLessThan(promos.start);
      }
    }
  });

  it("hourly: a promotions read the server left out is a skip on its unit, with the server's reason", async () => {
    const run = timedRunner(HOURLY_RESULTS, () => 0);
    const units: IngestRunUnit[] = [];
    await runSourcesPoll(run.x, { ...HOURLY, santanderPromosFetch: null, santanderPromosSkip: "read at 2026-12-15 07:31 Chile", lanes: ON, units });
    expect(run.events.some((e) => e.key === "fetch:santander-promos")).toBe(false);
    expect(units.find((u) => u.id === "santander-promos")!.skipped).toEqual([{ label: "Santander promotions", reason: "read at 2026-12-15 07:31 Chile" }]);
  });

  it("hourly: a Lider read the Santander veto leaves alone starts with the run", async () => {
    const slowMail = (key: string) => (key === "track:shipments" ? 10 : 1);
    const { x, events } = timedRunner(HOURLY_RESULTS, slowMail);
    await runSourcesPoll(x, { ...HOURLY, santanderVeto: () => "latched", lanes: ON });
    const lider = events.find((e) => e.key === "fetch:lider-bci")!;
    expect(lider.start).toBeLessThan(events.find((e) => e.key === "track:shipments")!.end);
  });

  const dailyScenarios: (Scenario & { opts: Partial<DailyPollOptions> })[] = [
    { name: "every gate open", results: DAILY_RESULTS, opts: {} },
    { name: "nothing asked", opts: { afpUnoFetch: null, payslips: null, metlifeRead: null } },
    { name: "a dry run", results: DAILY_RESULTS, opts: { dryRun: true } },
    { name: "failed bank sessions", results: DAILY_RESULTS, failing: ["fetch:santander", "fetch:lider-bci"], opts: {} },
    { name: "a payslip mail, no Racional mail", results: { "fetch:buk-payslip-mails": { staged: 1 } }, opts: { payslips: null } },
  ];
  it.each(dailyScenarios)("daily: $name", async ({ results = {}, failing = [], opts }) => {
    const off = timedRunner(results, () => 0, failing);
    const offResult = await runSourcesPoll(off.x, { ...DAILY, ...opts, lanes: OFF });
    for (const seed of [51, 52, 53]) {
      const on = timedRunner(results, random(seed), failing);
      expect(await runSourcesPoll(on.x, { ...DAILY, ...opts, lanes: ON })).toEqual(offResult);
      expect(on.x.steps).toEqual(off.x.steps);
      expect([...on.notes].sort()).toEqual([...off.notes].sort());
    }
  });
});

describe("the closing steps", () => {
  it("the daily poll's statement JSON starts after every other step ended but the checks of what it wrote and the cfraser backup, which start after it; the settles after their pairers", async () => {
    for (const seed of [31, 32, 33]) {
      const { events } = await daily(ON, random(seed));
      const closing = events.find((e) => e.key === "import:santander-statements")!;
      const integrity = events.find((e) => e.key === "server-task ledger_integrity_check")!;
      const backup = events.find((e) => e.key === "backup:cfraser")!;
      const cupo = events.find((e) => e.key === "server-task cc_bank_cupo_check")!;
      const mirrors = events.find((e) => e.label === "Convert CC payment mirrors after statements")!;
      const after = [closing, mirrors, cupo, integrity, backup];
      for (const e of events) if (!after.includes(e)) expect(e.end, e.label).toBeLessThan(closing.start);
      expect(closing.end).toBeLessThan(mirrors.start);
      expect(mirrors.end).toBeLessThan(cupo.start);
      expect(cupo.end).toBeLessThan(integrity.start);
      expect(closing.end).toBeLessThan(backup.start);
      const end = (key: string) => events.find((e) => e.key === key)!.end;
      const start = (key: string) => events.find((e) => e.key === key)!.start;
      expect(end("import:transfer-mails")).toBeLessThan(start("server-task transfer_notices_settle"));
      expect(end("import:utility-bills")).toBeLessThan(start("server-task utility_bills_settle"));
      expect(end("import:cfraser-inbox")).toBeLessThan(start("import:santander-movements"));
    }
  });
});

describe("the bank cupo check of the daily poll", () => {
  it("judges the reading although the statement import failed", async () => {
    const { x, events } = timedRunner(DAILY_RESULTS, () => 0, ["import:santander-statements"]);
    await runSourcesPoll(x, { ...DAILY, lanes: ON });
    expect(events.map((e) => e.key)).toContain("server-task cc_bank_cupo_check");
  });
});

describe("the Fintual catalog and the broker mails", () => {
  it("a catalog that takes minutes to read is on file before the Fintual mails are imported, in either lane mode", async () => {
    for (const lanes of [ON, OFF]) {
      const { events } = await daily(lanes, (key) => (key === "fetch:fintual-catalog" ? 60 : 0));
      const at = (key: string) => events.find((e) => e.key === key)!;
      expect(at("fetch:fintual-catalog").end).toBeLessThan(at("import:fintual-emails").start);
    }
  });

  it("a catalog that fails holds no import back", async () => {
    const { x, events } = timedRunner(DAILY_RESULTS, () => 0, ["fetch:fintual-catalog"]);
    await runSourcesPoll(x, { ...DAILY, lanes: ON });
    expect(events.map((e) => e.key)).toContain("import:fintual-emails");
  });
});

const BAD_TABLE = {
  bad: { label: "Bad", stage: "start", after: [] },
  "after-bad": { label: "After bad", stage: "feeds", after: ["bad"] },
  other: { label: "Other", stage: "start", after: [] },
} as const;

describe("LanePlan", () => {
  it("lets the other lanes finish when a unit throws, skips what waited for it, then throws", async () => {
    for (const lanes of [ON, OFF]) {
      const { x, events } = timedRunner({}, () => 1);
      const plan = new LanePlan(x, lanes, { sink: null, describe: BAD_TABLE });
      const bad = plan.unit("bad", [], async (y) => {
        await y.step("a", { script: "a", args: [], timeoutMs: 1 });
        throw new Error("bug");
      });
      plan.unit("after-bad", [bad], async (y) => void (await y.step("b", { script: "b", args: [], timeoutMs: 1 })));
      plan.unit("other", [], async (y) => void (await y.step("c", { script: "c", args: [], timeoutMs: 1 })));
      await expect(plan.finish()).rejects.toThrow("bug");
      expect(events.map((e) => e.label)).not.toContain("b");
      // Lanes on, the unrelated lane still ran; lanes off, nothing after the failure did (as before lanes).
      expect(events.map((e) => e.label).includes("c")).toBe(lanes.parallel);
      expect(x.steps.map((s) => s.label)).toEqual(lanes.parallel ? ["a", "c"] : ["a"]);
    }
  });
});

describe("a step with nothing to import", () => {
  it("is a passed step that found nothing, not a skip", async () => {
    const { x, notes } = timedRunner({ imp: { nothing_to_do: "no staged files" }, other: { inserted: 1 } }, () => 0);
    const units: IngestRunUnit[] = [];
    const plan = new LanePlan(x, ON, { sink: units, describe: BAD_TABLE });
    plan.unit("bad", [], async (y) => {
      await y.step("Import", { script: "imp", args: [], timeoutMs: 1 });
      await y.step("Other", { script: "other", args: [], timeoutMs: 1 });
    });
    await plan.finish();
    expect(x.steps.map((s) => s.label)).toEqual(["Import", "Other"]);
    expect(x.steps[0]).toMatchObject({ ok: true, found: 0, nothing: "no staged files" });
    expect(x.steps[1]).toMatchObject({ found: 1 });
    expect(units[0]?.skipped).toBeUndefined();
    expect(notes).not.toContain(skipLine("Import", "no staged files"));
  });
});

describe("the run's shape", () => {
  it.each([
    ["hourly", HOURLY_POLL_UNITS, (x: StepRunner, units: IngestRunUnit[]) => runSourcesPoll(x, { ...HOURLY, lanes: ON, units }), HOURLY_RESULTS],
    ["mail", MAIL_POLL_UNITS, (x: StepRunner, units: IngestRunUnit[]) => runMailPoll(x, { ...MAIL, lanes: ON, units }), MAIL_RESULTS],
    ["daily", DAILY_POLL_UNITS, (x: StepRunner, units: IngestRunUnit[]) => runSourcesPoll(x, { ...DAILY, lanes: ON, units }), DAILY_RESULTS],
  ] as const)("the %s poll declares every unit of its table, in stage order, and tags every step", async (_poll, table, run, results) => {
    const { x } = timedRunner(results, () => 0);
    const units: IngestRunUnit[] = [];
    await run(x, units);
    expect(units.map((u) => u.id)).toEqual(Object.keys(table));
    expect(ingestRunShapeProblem(units, x.steps)).toBeNull();
    expect(units.every((u) => u.outcome === "ran")).toBe(true);
    expect(x.steps.every((s) => s.unit !== undefined)).toBe(true);
  });

  it("records a unit that throws and the units that never started", async () => {
    for (const lanes of [ON, OFF]) {
      const { x } = timedRunner({}, () => 1);
      const units: IngestRunUnit[] = [];
      const plan = new LanePlan(x, lanes, { sink: units, describe: BAD_TABLE });
      const bad = plan.unit("bad", [], async (y) => {
        await y.step("a", { script: "a", args: [], timeoutMs: 1 });
        throw new Error("bug");
      });
      plan.unit("after-bad", [bad], async (y) => void (await y.step("b", { script: "b", args: [], timeoutMs: 1 })));
      plan.unit("other", [], async (y) => void (await y.step("c", { script: "c", args: [], timeoutMs: 1 })));
      await expect(plan.finish()).rejects.toThrow("bug");
      expect(units.map((u) => [u.id, u.outcome, u.after])).toEqual([
        ["bad", "threw", []],
        ["after-bad", "not_started", ["bad"]],
        // Lanes off, every unit waits for the ones declared before it.
        ["other", lanes.parallel ? "ran" : "not_started", []],
      ]);
      expect(x.steps.map((s) => [s.label, s.unit])).toEqual(lanes.parallel ? [["a", "bad"], ["c", "other"]] : [["a", "bad"]]);
    }
  });

  it("refuses a unit its poll's table does not name", () => {
    const { x } = timedRunner({}, () => 0);
    const plan = new LanePlan(x, ON, { sink: null, describe: {} });
    expect(() => plan.unit("ghost", [], async () => {})).toThrow("not in the poll's unit table");
  });

  it("refuses a unit whose waits differ from its table entry, recorded or not", () => {
    for (const sink of [null, []]) {
      const { x } = timedRunner({}, () => 0);
      const plan = new LanePlan(x, ON, { sink, describe: BAD_TABLE });
      const bad = plan.unit("bad", [], async () => {});
      expect(() => plan.unit("other", [bad], async () => {})).toThrow("the poll's unit table says []");
      expect(() => plan.unit("after-bad", [], async () => {})).toThrow("the poll's unit table says [bad]");
    }
  });

  it("runs one unit alone: the others settle idle, the shape is that unit waiting for nothing", async () => {
    for (const lanes of [ON, OFF]) {
      const { x } = timedRunner({}, () => 0);
      const units: IngestRunUnit[] = [];
      const plan = new LanePlan(x, lanes, { sink: units, describe: BAD_TABLE, solo: "after-bad" });
      let ranBad = false;
      const bad = plan.unit("bad", [], async () => void (ranBad = true));
      const after = plan.unit("after-bad", [bad], async (y) => void (await y.step("b", { script: "b", args: [], timeoutMs: 1 })));
      await plan.finish();
      await after.done;
      expect(ranBad).toBe(false);
      expect(units.map((u) => [u.id, u.outcome, u.after])).toEqual([["after-bad", "ran", []]]);
      expect(ingestRunShapeProblem(units, x.steps as never)).toBeNull();
      expect(x.steps.map((st) => [st.label, st.unit])).toEqual([["b", "after-bad"]]);
    }
  });

  it("still checks the table for the units a solo run leaves out, and refuses a unit the poll lacks", async () => {
    const { x } = timedRunner({}, () => 0);
    const plan = new LanePlan(x, ON, { sink: [], describe: BAD_TABLE, solo: "after-bad" });
    expect(() => plan.unit("ghost", [], async () => {})).toThrow("not in the poll's unit table");
    const bad = plan.unit("bad", [], async () => {});
    expect(() => plan.unit("after-bad", [], async () => {})).toThrow("the poll's unit table says [bad]");
    expect(bad.id).toBe("bad");
    const { x: x2 } = timedRunner({}, () => 0);
    const missing = new LanePlan(x2, ON, { sink: [], describe: BAD_TABLE, solo: "nope" });
    missing.unit("bad", [], async () => {});
    await expect(missing.finish()).rejects.toThrow("the poll has no unit nope");
  });

  it("solo polls: each unit alone runs only its own steps, whatever the gates read from the units it waits for", async () => {
    for (const [poll, units, run] of [
      ["hourly", HOURLY_POLL_UNITS, async (solo: string) => { const { x } = timedRunner(HOURLY_RESULTS, () => 0); const sink: IngestRunUnit[] = []; await runSourcesPoll(x, { ...HOURLY, lanes: ON, units: sink, solo }); return { x, sink }; }],
      ["daily", DAILY_POLL_UNITS, async (solo: string) => { const { x } = timedRunner(DAILY_RESULTS, () => 0); const sink: IngestRunUnit[] = []; await runSourcesPoll(x, { ...DAILY, afcFetch: { reason: "by hand" }, lanes: ON, units: sink, solo }); return { x, sink }; }],
    ] as const) {
      for (const id of Object.keys(units)) {
        const { x, sink } = await run(id);
        expect(sink.map((u) => u.id), `${poll} ${id}`).toEqual([id]);
        expect(sink[0]!.after).toEqual([]);
        // Never a vacuous run: with the server's extras forced and the gates open, the unit does work.
        expect(x.steps.length, `${poll} ${id} ran no step`).toBeGreaterThan(0);
        expect(x.steps.every((st) => st.unit === id), `${poll} ${id}`).toBe(true);
      }
    }
  });
});
