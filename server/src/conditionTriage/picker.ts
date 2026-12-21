/**
 * Which open conditions a triage job takes up (docs/condition-triage-plan.md §1.5). The rule is the
 * pure {@link pickConditionsToTriage}; {@link loadPickInputs} reads its inputs from the database.
 */
import type { TriageTier } from "nw-tracker-contracts/requests/conditionFindings";
import { db } from "../db.js";
import { chileWallClockAt } from "../chileDate.js";
import { conditionTriageTier } from "./families/index.js";
import { blockingQuestionsUnanswered, failedAttemptsOfEpisode, lastSkippedAtOfEpisode, latestFindingOfEpisode, openEpisodes } from "./findings.js";

/** At most this many conditions per job that may reach the model (tier `synthetic`), newest notification first. */
export const MAX_CONDITIONS_PER_JOB = 5;
/**
 * At most this many `rules`-tier conditions per job, taken first: cheap and local, so they never
 * count against {@link MAX_CONDITIONS_PER_JOB} (docs/everything-attention-plan.md §4.2).
 */
export const MAX_RULES_CONDITIONS_PER_JOB = 50;
/** An episode whose attempts ended this many times without an answer is not picked again. */
export const MAX_FAILED_ATTEMPTS_PER_EPISODE = 3;

/** An open condition, with how far the triage goes with it (`conditionTriageTier`: `none` is never picked). */
export type PickCondition = { key: string; episode_message_id: number; newest_message_id: number; tier: TriageTier };

export type PickFinding = {
  basis_message_id: number;
  /** The Chile day the finding was stored. */
  created_day: string;
  created_at: string;
  expect_by: string | null;
  blocking_unanswered: boolean;
  unconfirmed_at: string | null;
  /** Set aside («Not right»), or closed to the model by the user's «local» choice: only a new notification reopens it. */
  set_aside: boolean;
};

export type PickInputs = {
  open: PickCondition[];
  /** The newest finding of each open episode (by episode id). */
  findings: ReadonlyMap<number, PickFinding>;
  /** The newest answer or note the user wrote on each key (`created_at`). */
  latestAnswerAt: ReadonlyMap<string, string>;
  failedAttempts: ReadonlyMap<number, number>;
  /** When a job last took each open episode up and skipped it (the shadow period sends nothing and stores no finding). */
  lastSkippedAt: ReadonlyMap<number, string>;
  todayYmd: string;
  /** Keys asked for by hand («Investigate now»): taken first, whatever their finding says. */
  manualKeys: readonly string[];
};

export type PickReason = "no_finding" | "notified_again" | "answered" | "expect_by_passed" | "unconfirmed" | "manual";
export type Picked = PickCondition & { reason: PickReason };

/** Why a finding is due for another look, or null. */
function dueAgain(c: PickCondition, f: PickFinding, latestAnswerAt: string | undefined, todayYmd: string): PickReason | null {
  if (c.newest_message_id > f.basis_message_id && f.created_day < todayYmd) return "notified_again";
  if (f.set_aside) return null;
  if (latestAnswerAt != null && latestAnswerAt > f.created_at) return "answered";
  if (f.blocking_unanswered) return null;
  if (f.expect_by != null && f.expect_by < todayYmd) return "expect_by_passed";
  if (f.unconfirmed_at != null && f.unconfirmed_at > f.created_at) return "unconfirmed";
  return null;
}

/**
 * The conditions a job takes up: those asked for by hand first, then the `rules`-tier ones due
 * (at most {@link MAX_RULES_CONDITIONS_PER_JOB}), then the `synthetic` ones due (at most
 * {@link MAX_CONDITIONS_PER_JOB}), each newest notification first, those already skipped after the
 * rest and longest ago first, so the cap never holds on to the same ones. A key asked for by hand is never
 * dropped, but counts toward its tier's cap. A `none`-tier condition is never taken.
 */
export function pickConditionsToTriage(inputs: PickInputs): Picked[] {
  const manual: Picked[] = [];
  const rules: Picked[] = [];
  const synthetic: Picked[] = [];
  const taken = new Set<string>();
  const skippedAt = (c: PickCondition) => inputs.lastSkippedAt.get(c.episode_message_id) ?? "";
  const inTurn = [...inputs.open].sort((a, b) => skippedAt(a).localeCompare(skippedAt(b)) || b.newest_message_id - a.newest_message_id);
  const bucket = (tier: Exclude<TriageTier, "none">) => (tier === "rules" ? rules : synthetic);
  const counted = (tier: Exclude<TriageTier, "none">) => bucket(tier).length + manual.filter((p) => p.tier === tier).length;
  const cap = (tier: Exclude<TriageTier, "none">) => (tier === "rules" ? MAX_RULES_CONDITIONS_PER_JOB : MAX_CONDITIONS_PER_JOB);
  for (const key of inputs.manualKeys) {
    const c = inTurn.find((o) => o.key === key);
    if (!c || taken.has(key) || c.tier === "none") continue;
    manual.push({ ...c, reason: "manual" });
    taken.add(key);
  }
  for (const c of inTurn) {
    const tier = c.tier;
    if (tier === "none" || taken.has(c.key)) continue;
    if ((inputs.failedAttempts.get(c.episode_message_id) ?? 0) >= MAX_FAILED_ATTEMPTS_PER_EPISODE) continue;
    if (counted(tier) >= cap(tier)) continue;
    const f = inputs.findings.get(c.episode_message_id);
    const reason = f == null ? "no_finding" : dueAgain(c, f, inputs.latestAnswerAt.get(c.key), inputs.todayYmd);
    if (reason == null) continue;
    bucket(tier).push({ ...c, reason });
    taken.add(c.key);
  }
  return [...manual, ...rules, ...synthetic];
}

/** SQLite's UTC `YYYY-MM-DD HH:MM:SS` as a Chile day. */
function chileDayOfSqlUtc(at: string): string {
  return chileWallClockAt(new Date(`${at.replace(" ", "T")}Z`)).ymd;
}

export function loadPickInputs(now: Date, manualKeys: readonly string[] = []): PickInputs {
  const open = openEpisodes()
    .map((e) => ({ key: e.key, episode_message_id: e.episode_message_id, newest_message_id: e.newest_message_id, tier: conditionTriageTier(e.key) }))
    .filter((c) => c.tier !== "none");
  const findings = new Map<number, PickFinding>();
  const failedAttempts = new Map<number, number>();
  const lastSkippedAt = new Map<number, string>();
  const latestAnswerAt = new Map<string, string>();
  for (const c of open) {
    const f = latestFindingOfEpisode(c.episode_message_id);
    if (f) {
      findings.set(c.episode_message_id, {
        basis_message_id: f.basis_message_id,
        created_day: chileDayOfSqlUtc(f.created_at),
        created_at: f.created_at,
        expect_by: f.expect_by,
        blocking_unanswered: blockingQuestionsUnanswered(f),
        unconfirmed_at: f.unconfirmed_at,
        set_aside: f.dismissed_at != null || f.disclosure_choice === "local",
      });
    }
    failedAttempts.set(c.episode_message_id, failedAttemptsOfEpisode(c.episode_message_id));
    const skipped = lastSkippedAtOfEpisode(c.episode_message_id);
    if (skipped != null) lastSkippedAt.set(c.episode_message_id, skipped);
    const a = db.prepare(`SELECT MAX(created_at) AS at FROM condition_answers WHERE condition_key = ?`).get(c.key) as { at: string | null };
    if (a.at != null) latestAnswerAt.set(c.key, a.at);
  }
  return { open, findings, latestAnswerAt, failedAttempts, lastSkippedAt, todayYmd: chileWallClockAt(now).ymd, manualKeys };
}
