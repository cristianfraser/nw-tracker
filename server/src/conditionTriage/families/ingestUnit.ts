/**
 * `ingest-unit:<poll>:<unit>` (docs/everything-attention-plan.md §5.4): a unit of the daily or hourly
 * poll whose steps failed (`ingestRunConditions.ts`). Tier `rules`. The slice is the stored run
 * history only — the unit's last {@link HISTORY_RUNS} recorded non-dry runs in which it ran steps
 * (the poll's runs and the unit runs of it, `unitRunHistory`), each step's label, pass, timeout,
 * quiet `failure` and structured `failure_class` (the run report's step, `ingestRunStepSchema`),
 * with the run's id and time. Never a step's `problems` or notice text: a rule reads only the class
 * the step's source stated (`ingest/src/stepFailure.ts`, an atom's `exitClasses`).
 *
 * A loud failure is one `isLoudFailure` counts (a quiet `log` or a `latched` step is not). The
 * rules read the latest run in which the unit failed loudly, in this order (first match wins):
 * - R2 needs the owner: one of its loud failed steps is `needs_owner` → a by-hand data fix whose
 *   text comes from {@link NEEDS_OWNER_FIX} by the class's kind (no value of the person's in it).
 * - R3 repeated: a step label failed loudly in each of the unit's last {@link REPEATED_RUNS} runs that
 *   recorded it, spanning at least {@link REPEATED_MIN_SPAN_MS} (so a run of hourly retries alone is
 *   no streak), whatever its class → code bug, one option with no code pointer (an ingest step
 *   keeps no stack in its report).
 * - R1 transient: every loud failed step of that run is `transient`, the unit failed in fewer
 *   than {@link TRANSIENT_STREAK_CAP} runs in a row, and that run is recent ({@link RECENT_RUN_MS}
 *   of the poll: one period plus a margin — an older one means the unit has not run since, a gate
 *   or a skip, so «the next run passes it» would be said every morning) → transient, `expect_by` = the Chile day of the
 *   poll's next slot after the cut plus {@link NEXT_RUN_MARGIN_MS}, never before today; the key is
 *   resolved by that run passing, and picked again once `expect_by` passed while it is open.
 * - Anything else (an unclassified failure, a transient one past the cap that is not repeated per
 *   step, a transient one the unit has not run since) fires no rule: the «no coded rule fits» finding names what is missing.
 */
import { ruleDecides, type FindingDraft, type RulesFinding } from "../investigate/rulesDraft.js";
import type { IngestPollKind, IngestRunKind, IngestStepFailureClass } from "nw-tracker-contracts";
import { chileWallClockAt } from "../../chileDate.js";
import { isLoudFailure, type DailyRunStep } from "../../dailyRunLog.js";
import { parseIngestUnitConditionKey, pollUnitTable, unitRunHistory } from "../../ingestRunConditions.js";
import { nextIngestSlotsAfter } from "../../ingestRunPolicy.js";
import type { TriageFamilyModule } from "./types.js";

/** How many of the unit's runs with steps the slice keeps, newest first. */
const HISTORY_RUNS = 20;
/** R3: this many consecutive loud failures of one step label. */
export const REPEATED_RUNS = 3;
/** R3: the streak's runs span at least this long (first to last recorded). */
export const REPEATED_MIN_SPAN_MS = 2 * 60 * 60_000;
/** R1: a transient failure in this many runs in a row or more is no longer read as transient. */
export const TRANSIENT_STREAK_CAP = 3;
/** R1: the failing run is at most this old when the triage reads it, per poll. */
export const RECENT_RUN_MS: Readonly<Record<IngestPollKind, number>> = { hourly: 2 * 60 * 60_000, nightly: 26 * 60 * 60_000, mail: 2 * 60 * 60_000 };
/** R1: the next run is expected to have recorded by its slot plus this. */
const NEXT_RUN_MARGIN_MS = 60 * 60_000;

type SliceStep = Pick<DailyRunStep, "label" | "ok" | "timed_out" | "failure" | "failure_class">;

type SliceRun = { run_id: number; kind: IngestRunKind; recorded_at: string; steps: SliceStep[] };

export type IngestUnitSlice = {
  key: string;
  poll: IngestPollKind;
  unit: string;
  unit_label: string;
  /** When the slice was cut (ISO instant) and the Chile day then. */
  now: string;
  today: string;
  /** The poll's next slot after `now` (ISO instant). */
  next_slot: string;
  /** The unit's runs with steps, newest first. */
  runs: SliceRun[];
};

function sliceStep(s: DailyRunStep): SliceStep {
  return {
    label: s.label,
    ok: s.ok,
    ...(s.timed_out ? { timed_out: true } : {}),
    ...(s.failure ? { failure: s.failure } : {}),
    ...(s.failure_class ? { failure_class: s.failure_class } : {}),
  };
}

function cutIngestUnitSlice(key: string, now: Date): IngestUnitSlice {
  const { poll, unit } = parseIngestUnitConditionKey(key);
  const label = pollUnitTable(poll)[unit]?.label;
  if (label == null) throw new Error(`ingest-unit family: ${unit} has no label in the ${poll} poll`);
  const runs: SliceRun[] = [];
  for (const run of unitRunHistory(poll, unit)) {
    if (run.steps.length === 0) continue;
    runs.push({ run_id: run.run_id, kind: run.kind, recorded_at: run.recorded_at, steps: run.steps.map(sliceStep) });
    if (runs.length >= HISTORY_RUNS) break;
  }
  return {
    key,
    poll,
    unit,
    unit_label: label,
    now: now.toISOString(),
    today: chileWallClockAt(now).ymd,
    next_slot: nextIngestSlotsAfter(now)[poll].toISOString(),
    runs,
  };
}

// ── the rules ───────────────────────────────────────────────────────────────────────────────────

type NeedsOwnerKind = Extract<IngestStepFailureClass, { class: "needs_owner" }>["kind"];

/** R2's by-hand fix per kind: what the owner does. Fixed text: no value of the person's. */
export const NEEDS_OWNER_FIX: Readonly<Record<NeedsOwnerKind, { label: string; why: string }>> = {
  passkey: {
    label: "Confirm this device at the site",
    why: "The site asks for this device's passkey, which only a person can confirm. Run the command the step's line names in a terminal on the server, confirm at the screen and keep the session; then run the unit again from the Activity page.",
  },
  credentials_rejected: {
    label: "Check the password and store it again",
    why: "The site refused the stored password. Sign in by hand to confirm it, then store it again in the fetch's Keychain item; the run reads the newer item and the bank-login latch clears on the next run.",
  },
  api_key_rejected: {
    label: "Store a new API key",
    why: "The site refused the stored API key: it was deleted, it expired or it may not read. No password is involved. Create a new read-only key in the site's settings, store it with the command the step's line names, then run the unit again from the Activity page.",
  },
  login_challenge: {
    label: "Answer the site's sign-in confirmation",
    why: "The site asks for a confirmation the scheduled run cannot give (a phone approval or a second factor). Sign in by hand once, then run the unit again from the Activity page.",
  },
  not_installed: {
    label: "Install what the step runs",
    why: "A program the step runs was never installed on this computer. The step's line names the one command that installs it: run it there, in the nw-tracker folder, then run the unit again from the Activity page.",
  },
  not_set_up: {
    label: "Answer the source's setup step",
    why: "A setting the step needs, which only you know, is missing or wrong in the source's file. The step's line names the setting and the file: answer that source's step in npm run setup, in the nw-tracker folder, or write the setting there, then run the unit again from the Activity page.",
  },
};

const loud = (run: SliceRun): SliceStep[] => run.steps.filter(isLoudFailure);

function runEvidence(run: SliceRun, steps: SliceStep[]): FindingDraft["evidence"][number] {
  const what = steps
    .map((s) => `${s.label}${s.timed_out ? " (timed out)" : ""}: ${s.failure_class ? `${s.failure_class.class}/${s.failure_class.kind}` : "unclassified"}`)
    .join("; ");
  return { kind: "row", ref: `ingest_runs:${run.run_id}`, note: `${run.kind} run recorded ${run.recorded_at}; failed ${what}`.slice(0, 300) };
}

/** The runs, newest first, in which the label has a record, up to its first pass: the label's current failure streak. */
function labelStreak(runs: readonly SliceRun[], label: string): SliceRun[] {
  const streak: SliceRun[] = [];
  for (const run of runs) {
    const records = run.steps.filter((s) => s.label === label);
    if (records.length === 0) continue;
    if (!records.some(isLoudFailure)) break;
    streak.push(run);
  }
  return streak;
}

/** How many runs in a row, newest first, the unit failed loudly in. */
function unitStreak(runs: readonly SliceRun[]): number {
  let n = 0;
  for (const run of runs) {
    if (loud(run).length === 0) break;
    n += 1;
  }
  return n;
}

const spanMs = (streak: readonly SliceRun[]): number =>
  streak.length < 2 ? 0 : Date.parse(streak[0]?.recorded_at ?? "") - Date.parse(streak[streak.length - 1]?.recorded_at ?? "");

export function explainIngestUnit(slice: IngestUnitSlice): RulesFinding | null {
  const latest = slice.runs.find((r) => loud(r).length > 0);
  if (latest == null) return null;
  const failed = loud(latest);
  const unit = `the ${slice.poll} poll's unit «${slice.unit_label}»`;

  // R2: a step the owner must unblock.
  const owner = failed.find((s) => s.failure_class?.class === "needs_owner");
  if (owner?.failure_class?.class === "needs_owner") {
    const fix = NEEDS_OWNER_FIX[owner.failure_class.kind];
    return ruleDecides({
      verdict: "data_fix",
      confidence: "high",
      summary: `Step «${owner.label}» of ${unit} failed because it needs its owner (${owner.failure_class.kind}): no later run passes it on its own.`,
      evidence: [runEvidence(latest, failed)],
      options: [{ id: "a", label: fix.label, why: fix.why, actions: [], code_pointers: [], pattern: null, proof: null }],
    });
  }

  // R3: one step failing run after run, whatever its class.
  for (const step of failed) {
    const streak = labelStreak(slice.runs, step.label);
    if (streak.length >= REPEATED_RUNS && spanMs(streak) >= REPEATED_MIN_SPAN_MS) {
      return ruleDecides({
        verdict: "code_bug",
        confidence: "medium",
        summary: `Step «${step.label}» of ${unit} failed in each of its last ${streak.length} runs (from ${streak[streak.length - 1]?.recorded_at} to ${streak[0]?.recorded_at}): a failure that repeats is no passing hiccup; the site or the fetcher changed.`,
        evidence: streak.map((r) => runEvidence(r, loud(r).filter((s) => s.label === step.label))),
        options: [
          {
            id: "a",
            label: "Read the step's run log and trace, and fix the fetcher",
            why: "The run report keeps no stack: the step's problems are in the run's pipeline on the Activity page, its output in the poll's log, and a browser step's trace folder is named in its failure.",
            actions: [],
            code_pointers: [],
            pattern: null,
            proof: null,
          },
        ],
      });
    }
  }

  // R1: every failure of the run is one its source called transient, and not for long.
  const streak = unitStreak(slice.runs);
  const recent = Date.parse(slice.now) - Date.parse(latest.recorded_at) <= RECENT_RUN_MS[slice.poll];
  if (failed.every((s) => s.failure_class?.class === "transient") && streak < TRANSIENT_STREAK_CAP && recent) {
    const by = chileWallClockAt(new Date(Date.parse(slice.next_slot) + NEXT_RUN_MARGIN_MS)).ymd;
    const kinds = [...new Set(failed.map((s) => s.failure_class?.kind))].join(", ");
    return ruleDecides({
      verdict: "transient",
      confidence: "medium",
      summary: `${unit.charAt(0).toUpperCase()}${unit.slice(1)} failed with a passing cause (${kinds}) in ${streak === 1 ? "its latest run" : `its last ${streak} runs`}; the next run (slot ${slice.next_slot}) is expected to pass it.`,
      evidence: [runEvidence(latest, failed)],
      expect_by: by > slice.today ? by : slice.today,
    });
  }
  return null;
}

export const ingestUnitFamily = {
  cutSlice: (key: string, _windowDays: number, now: Date) => cutIngestUnitSlice(key, now),
  explain: (slice: IngestUnitSlice) => explainIngestUnit(slice),
  missingEvidence:
    "The failed step's structured class (failure_class on the run report's step, stated where the error is known): this failure was unclassified, or a transient one repeated without one step failing in enough runs to call it a bug, or a transient one the unit has not run since (run the unit from the Activity page). Read the run's pipeline and the poll's log.",
} satisfies TriageFamilyModule<IngestUnitSlice>;

/** For tests: the slice at a given instant. */
export const cutIngestUnitSliceAt = cutIngestUnitSlice;
