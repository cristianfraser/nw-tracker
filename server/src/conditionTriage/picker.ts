/**
 * Which open conditions a triage job takes up (docs/condition-triage-plan.md §1.5). The rule is the
 * pure {@link pickConditionsToTriage}; {@link loadPickInputs} reads its inputs from the database.
 */
import { CONDITION_TRIAGE_CONDITION_KEY, triageFamilyOf } from "nw-tracker-contracts/requests/conditionFindings";
import { db } from "../db.js";
import { chileWallClockAt } from "../chileDate.js";
import { blockingQuestionsUnanswered, failedAttemptsOfEpisode, latestFindingOfEpisode, openEpisodes } from "./findings.js";

/** At most this many conditions per job, newest notification first. */
export const MAX_CONDITIONS_PER_JOB = 5;
/** An episode whose attempts ended this many times without an answer is not picked again. */
export const MAX_FAILED_ATTEMPTS_PER_EPISODE = 3;

export type PickCondition = { key: string; episode_message_id: number; newest_message_id: number };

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
  todayYmd: string;
  /** Keys asked for by hand («Investigate now»): taken first, whatever their finding says. */
  manualKeys: readonly string[];
};

export type PickReason = "no_finding" | "notified_again" | "answered" | "expect_by_passed" | "unconfirmed" | "manual";
export type Picked = { key: string; episode_message_id: number; newest_message_id: number; reason: PickReason };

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

export function pickConditionsToTriage(inputs: PickInputs): Picked[] {
  const out: Picked[] = [];
  const taken = new Set<string>();
  const eligible = (c: PickCondition) =>
    c.key !== CONDITION_TRIAGE_CONDITION_KEY &&
    triageFamilyOf(c.key) != null &&
    (inputs.failedAttempts.get(c.episode_message_id) ?? 0) < MAX_FAILED_ATTEMPTS_PER_EPISODE;
  const byNewest = [...inputs.open].sort((a, b) => b.newest_message_id - a.newest_message_id);
  for (const key of inputs.manualKeys) {
    const c = byNewest.find((o) => o.key === key);
    if (!c || taken.has(key) || c.key === CONDITION_TRIAGE_CONDITION_KEY || triageFamilyOf(c.key) == null) continue;
    out.push({ ...c, reason: "manual" });
    taken.add(key);
  }
  for (const c of byNewest) {
    if (out.length >= MAX_CONDITIONS_PER_JOB) break;
    if (taken.has(c.key) || !eligible(c)) continue;
    const f = inputs.findings.get(c.episode_message_id);
    const reason = f == null ? "no_finding" : dueAgain(c, f, inputs.latestAnswerAt.get(c.key), inputs.todayYmd);
    if (reason == null) continue;
    out.push({ ...c, reason });
    taken.add(c.key);
  }
  return out.slice(0, Math.max(MAX_CONDITIONS_PER_JOB, inputs.manualKeys.length));
}

/** SQLite's UTC `YYYY-MM-DD HH:MM:SS` as a Chile day. */
function chileDayOfSqlUtc(at: string): string {
  return chileWallClockAt(new Date(`${at.replace(" ", "T")}Z`)).ymd;
}

export function loadPickInputs(now: Date, manualKeys: readonly string[] = []): PickInputs {
  const open = openEpisodes()
    .filter((e) => triageFamilyOf(e.key) != null)
    .map((e) => ({ key: e.key, episode_message_id: e.episode_message_id, newest_message_id: e.newest_message_id }));
  const findings = new Map<number, PickFinding>();
  const failedAttempts = new Map<number, number>();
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
    const a = db.prepare(`SELECT MAX(created_at) AS at FROM condition_answers WHERE condition_key = ?`).get(c.key) as { at: string | null };
    if (a.at != null) latestAnswerAt.set(c.key, a.at);
  }
  return { open, findings, latestAnswerAt, failedAttempts, todayYmd: chileWallClockAt(now).ymd, manualKeys };
}
