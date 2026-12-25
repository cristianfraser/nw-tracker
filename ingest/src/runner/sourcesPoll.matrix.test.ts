import { DAILY_POLL_UNITS, HOURLY_POLL_UNITS, type IngestRunUnit } from "nw-tracker-contracts";
import { describe, expect, it } from "vitest";
import type { StepResult } from "../stepResult.js";
import type { LaneOptions } from "./lanes.js";
import { runSourcesPoll, type SourcesPollOptions } from "./sourcesPoll.js";
import { fakeRunner } from "./testRunner.js";

/**
 * The sources poll's behaviour matrix: for each profile (the full run of the daily slot, the
 * regular one of every other hour), a set of scenarios — server requests, step results, vetoes,
 * dry and manual runs, lanes off and on, each unit alone — and what the poll did: every command in
 * order, its notes, the step labels, the units that did not simply run (another outcome, or steps
 * left out) and the outcome it returns. A scenario that does exactly what an earlier one did records
 * that one's name. The file snapshot is the poll's contract; a change to it is a change of
 * behaviour, read in review.
 */

const OFF: LaneOptions = { parallel: false, parallelBankSessions: false };
const ON: LaneOptions = { parallel: true, parallelBankSessions: false };
const ON_BANKS: LaneOptions = { parallel: true, parallelBankSessions: true };

type HourlyPollOptions = Extract<SourcesPollOptions, { profile: "regular" }>;
type DailyPollOptions = Extract<SourcesPollOptions, { profile: "full" }>;

type Scenario<O> = { name: string; options: O; results?: Record<string, StepResult>; failing?: string[]; codes?: Record<string, number> };

type Outcome = {
  calls: string[];
  notes: string[];
  labels: string[];
  /** Unit id → what became of it; its skips' reasons are in the notes. A unit that ran whole is left out. */
  units: Record<string, string>;
  result: unknown;
};

async function play<O extends SourcesPollOptions>(
  run: (x: ReturnType<typeof fakeRunner>["x"], o: O) => Promise<unknown>,
  s: Scenario<O>
): Promise<Outcome> {
  const { x, calls, notes } = fakeRunner(s.results ?? {}, s.failing ?? [], s.codes ?? {});
  const units: IngestRunUnit[] = [];
  let result: unknown;
  try {
    result = await run(x, { ...s.options, units });
  } catch (err) {
    result = { threw: err instanceof Error ? err.message : String(err) };
  }
  // Every run reports its profile's units (one alone: that one, waiting for none), in declared order and as declared.
  expect(units.map(({ id, label, stage, after }) => ({ id, label, stage, after })), s.name).toEqual(
    Object.entries(s.options.profile === "full" ? DAILY_POLL_UNITS : HOURLY_POLL_UNITS)
      .filter(([id]) => s.options.solo == null || id === s.options.solo)
      .map(([id, u]) => ({ id, ...u, after: s.options.solo == null ? u.after : [] }))
  );
  // With lanes on, steps of independent units interleave as their promises settle: the commands
  // and notes are compared as sets (the step labels and the units come back in declared order).
  const parallel = s.options.lanes.parallel;
  return {
    calls: parallel ? [...calls].sort() : calls,
    notes: parallel ? [...notes].sort() : notes,
    labels: x.steps.map((st) => (st.unit ? `${st.unit}: ${st.label}${st.ok ? "" : " (failed)"}` : `${st.label}${st.ok ? "" : " (failed)"}`)),
    units: Object.fromEntries(
      units
        .filter((u) => u.outcome !== "ran" || u.skipped != null)
        .map((u) => [u.id, [u.outcome, ...(u.skipped ?? []).map((k) => `skipped ${k.label}`)].join("; ")])
    ),
    result,
  };
}

/** Every scenario's outcome by name, a repeat as the name of the scenario it repeats. */
async function matrix<O extends SourcesPollOptions>(
  run: (x: ReturnType<typeof fakeRunner>["x"], o: O) => Promise<unknown>,
  scenarios: Scenario<O>[]
): Promise<string> {
  const out: Record<string, Outcome | string> = {};
  const firstWith = new Map<string, string>();
  for (const s of scenarios) {
    const outcome = await play(run, s);
    const text = JSON.stringify(outcome);
    const first = firstWith.get(text);
    out[s.name] = first == null ? outcome : `same as «${first}»`;
    if (first == null) firstWith.set(text, s.name);
  }
  return JSON.stringify(out, null, 2) + "\n";
}

// ── The regular profile (every :30 slot but the daily's) ─────────────────────────────────────────

const REGULAR_QUIET: HourlyPollOptions = {
  profile: "regular",
  dryRun: false,
  santanderFetch: null,
  santanderSkip: "balances agree as of the last read",
  santanderVeto: () => null,
  groceryInboxCount: () => 0,
  metlifeRead: null,
  liderFetch: null,
  liderSkip: "read 20 min ago",
  santanderPromosFetch: null,
  santanderPromosSkip: "read today",
  liderVeto: () => null,
  recordLiderFetch: () => {},
  lanes: OFF,
};

const REGULAR_ASKED: HourlyPollOptions = {
  ...REGULAR_QUIET,
  santanderFetch: { mode: "balance-poll", reason: "the hour's poll" },
  liderFetch: { reason: "the hour's read" },
  metlifeRead: { mode: "quote", reason: "the 11th" },
  santanderPromosFetch: { reason: "the day's read" },
};

const ALL_LISTINGS: Record<string, StepResult> = {
  "fetch:santander": { fetch: ["card-movements", "checking-movements", "checking-usd-movements"], differs: true },
  "import:lider-movements": { inserted: 1 },
  "server-task transfer_notices_settle": { inserted: 1 },
  "server-task utility_bills_settle": { inserted: 1 },
};

const REGULAR: Scenario<HourlyPollOptions>[] = [
  { name: "quiet hour", options: REGULAR_QUIET },
  { name: "every read asked, nothing differs", options: REGULAR_ASKED, results: { "fetch:santander": { fetch: [] } } },
  { name: "card movements read", options: REGULAR_ASKED, results: { "fetch:santander": { fetch: ["card-movements"] } } },
  { name: "checking movements read", options: REGULAR_ASKED, results: { "fetch:santander": { fetch: ["checking-movements"] } } },
  { name: "dollar checking read", options: REGULAR_ASKED, results: { "fetch:santander": { fetch: ["checking-usd-movements"] } } },
  { name: "every listing read, a difference stands", options: REGULAR_ASKED, results: ALL_LISTINGS },
  { name: "balance poll never got the server's answer", options: REGULAR_ASKED, results: {}, failing: ["fetch:santander"] },
  { name: "santander vetoed", options: { ...REGULAR_ASKED, santanderVeto: () => "login latched" } },
  { name: "lider vetoed", options: { ...REGULAR_ASKED, liderVeto: () => "tried 5 min ago" } },
  { name: "lider needs a person", options: REGULAR_ASKED, codes: { "fetch:lider-bci": 3 } },
  { name: "lider turnstile", options: REGULAR_ASKED, codes: { "fetch:lider-bci": 5 } },
  { name: "lider wrote rows", options: { ...REGULAR_QUIET, liderFetch: { reason: "asked" } }, results: { "import:lider-movements": { inserted: 2 } } },
  { name: "grocery photos waiting", options: { ...REGULAR_QUIET, groceryInboxCount: () => 2 } },
  { name: "dry run, every read asked", options: { ...REGULAR_ASKED, dryRun: true } },
  { name: "manual, every read asked", options: { ...REGULAR_ASKED, manual: true }, results: ALL_LISTINGS },
  { name: "lanes on", options: { ...REGULAR_ASKED, lanes: ON }, results: ALL_LISTINGS },
  { name: "lanes on, parallel bank sessions", options: { ...REGULAR_ASKED, lanes: ON_BANKS }, results: ALL_LISTINGS },
  ...Object.keys(HOURLY_POLL_UNITS).map((id) => ({ name: `solo ${id}`, options: { ...REGULAR_ASKED, solo: id }, results: ALL_LISTINGS })),
  ...Object.keys(HOURLY_POLL_UNITS).map((id) => ({ name: `solo ${id}, nothing asked`, options: { ...REGULAR_QUIET, solo: id } })),
];

// ── The full profile (the daily slot) ────────────────────────────────────────────────────────────

const FULL_QUIET: DailyPollOptions = {
  profile: "full",
  dryRun: false,
  afpUnoFetch: null,
  afcFetch: null,
  payslips: null,
  metlifeRead: null,
  recordLiderFetch: () => {},
  lanes: OFF,
};

const FULL_ASKED: DailyPollOptions = {
  ...FULL_QUIET,
  afpUnoFetch: { reason: "every night" },
  afcFetch: { reason: "contribution expected", expected_period: "2030-09", overdue: false },
  payslips: { fetch: true, reason: "the 3rd", period: "2030-09" },
  metlifeRead: { mode: "posted", reason: "a receipt" },
};

const FULL_MAIL: Record<string, StepResult> = {
  "import:racional-emails": { read_brokers: ["racional"] },
  "fetch:afc-cartolas": { staged: 1 },
  "fetch:buk-payslip-mails": { staged: 1 },
  "import:metlife-receipts": { staged: 1 },
};

const FULL: Scenario<DailyPollOptions>[] = [
  { name: "nothing asked", options: FULL_QUIET },
  { name: "every portal asked", options: FULL_ASKED },
  { name: "mail staged, nothing asked", options: FULL_QUIET, results: FULL_MAIL },
  { name: "every portal asked, mail staged", options: FULL_ASKED, results: FULL_MAIL },
  { name: "afc overdue", options: { ...FULL_ASKED, afcFetch: { reason: "late", expected_period: "2030-08", overdue: true } } },
  { name: "payslips import only", options: { ...FULL_QUIET, payslips: { fetch: false, reason: "waits for its deposit", period: null } } },
  { name: "santander session fails", options: FULL_ASKED, failing: ["fetch:santander"] },
  { name: "lider needs a person", options: FULL_ASKED, codes: { "fetch:lider-bci": 3 } },
  { name: "lider turnstile", options: FULL_ASKED, codes: { "fetch:lider-bci": 5 } },
  { name: "shipments none due", options: FULL_QUIET, results: { "import:shipment-mails": { shipments_due: 0 } } },
  { name: "dry run, every portal asked", options: { ...FULL_ASKED, dryRun: true }, results: FULL_MAIL },
  { name: "manual, every portal asked", options: { ...FULL_ASKED, manual: true }, results: FULL_MAIL },
  { name: "lanes on", options: { ...FULL_ASKED, lanes: ON }, results: FULL_MAIL },
  { name: "lanes on, parallel bank sessions", options: { ...FULL_ASKED, lanes: ON_BANKS }, results: FULL_MAIL },
  ...Object.keys(DAILY_POLL_UNITS).map((id) => ({ name: `solo ${id}`, options: { ...FULL_ASKED, solo: id }, results: FULL_MAIL })),
  ...Object.keys(DAILY_POLL_UNITS).map((id) => ({ name: `solo ${id}, nothing asked`, options: { ...FULL_QUIET, solo: id } })),
];

describe("the sources poll's behaviour matrix", () => {
  it("regular profile", async () => {
    await expect(await matrix(runSourcesPoll, REGULAR)).toMatchFileSnapshot("./__matrix__/regular.json");
  });

  it("full profile", async () => {
    await expect(await matrix(runSourcesPoll, FULL)).toMatchFileSnapshot("./__matrix__/full.json");
  });
});
