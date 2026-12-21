/**
 * The condition triage's store (docs/condition-triage-plan.md §3.2): findings per episode of an open
 * condition, the user's answers, and the attempts that ended without a finding. Machine bookkeeping:
 * every table here is unlogged.
 *
 * An **episode** is the oldest open notification of a key (`MIN(id)` among the unresolved ones); it
 * stays while the condition is open. A finding names its episode and the newest notification it
 * investigated (`basis_message_id`); it is **stale** once a newer notification of the key exists.
 */
import { shadowRecordsOfJob } from "./shadowBundles.js";
import { z } from "zod";
import { isFactAction } from "nw-tracker-contracts/triageActions";
import {
  triageEvidenceSchema,
  triageOptionSchema,
  triageQuestionSchema,
  triageReproductionSchema,
  type ConditionAnswersInput,
  type ConditionFindingSubmit,
  type TriageOption,
  type TriageOptionId,
} from "nw-tracker-contracts/requests/conditionFindings";
import type { ConditionAnswerDto, ConditionFindingDto } from "nw-tracker-contracts/dto";
import { parseJsonWith } from "nw-tracker-contracts/formats/json";
import { db } from "../db.js";
import { InputError } from "../inputError.js";
import { factWritesIntact, factWritesOf } from "./factActions.js";

/** The open episode of a key: its oldest and newest open notification, or null when the condition is not open. */
export type ConditionEpisode = { key: string; episode_message_id: number; newest_message_id: number; newest_created_at: string; title: string };

export function openEpisode(key: string): ConditionEpisode | null {
  const row = db
    .prepare(
      `SELECT MIN(id) AS episode, MAX(id) AS newest FROM app_messages
       WHERE kind = 'notification' AND condition_key = ? AND resolved_at IS NULL`
    )
    .get(key) as { episode: number | null; newest: number | null };
  if (row.episode == null || row.newest == null) return null;
  const newest = db.prepare(`SELECT created_at, title FROM app_messages WHERE id = ?`).get(row.newest) as { created_at: string; title: string };
  return { key, episode_message_id: row.episode, newest_message_id: row.newest, newest_created_at: newest.created_at, title: newest.title };
}

/** Every open condition's episode, newest notification first. */
export function openEpisodes(): ConditionEpisode[] {
  const keys = db
    .prepare(
      `SELECT condition_key AS key, MAX(id) AS newest FROM app_messages
       WHERE kind = 'notification' AND condition_key IS NOT NULL AND resolved_at IS NULL
       GROUP BY condition_key ORDER BY newest DESC`
    )
    .all() as { key: string; newest: number }[];
  return keys.map((k) => {
    const e = openEpisode(k.key);
    if (!e) throw new Error(`condition ${k.key}: listed open, no open episode`);
    return e;
  });
}

type FindingRow = {
  id: number;
  condition_key: string;
  episode_message_id: number;
  basis_message_id: number;
  job_id: number | null;
  verdict: ConditionFindingDto["verdict"];
  confidence: ConditionFindingDto["confidence"];
  summary: string;
  evidence_json: string;
  options_json: string;
  questions_json: string;
  missing_evidence: string | null;
  expect_by: string | null;
  answers_seen_json: string;
  model: string;
  disclosure: ConditionFindingDto["disclosure"];
  reproduced: number | null;
  reproduction_json: string | null;
  snapshot_at: string;
  created_at: string;
  applied_option: TriageOptionId | null;
  applied_at: string | null;
  applied_by: "user" | "auto" | null;
  applied_result_json: string | null;
  confirmed_at: string | null;
  unconfirmed_at: string | null;
  undone_at: string | null;
  dismissed_at: string | null;
  disclosure_choice: "local" | "real" | null;
};

const FINDING_COLUMNS = `id, condition_key, episode_message_id, basis_message_id, job_id, verdict, confidence, summary, evidence_json,
  options_json, questions_json, missing_evidence, expect_by, answers_seen_json, model, disclosure, reproduced, reproduction_json,
  snapshot_at, created_at, applied_option, applied_at, applied_by, applied_result_json, confirmed_at, unconfirmed_at, undone_at,
  dismissed_at, disclosure_choice`;

const optionsSchema = z.array(triageOptionSchema);
const questionsSchema = z.array(triageQuestionSchema);
const evidenceSchema = z.array(triageEvidenceSchema);
const idsSchema = z.array(z.number().int());

/** The episode is closed, or the finding names another episode or a notification newer than the key's. */
export class EpisodeClosedError extends InputError {
  constructor(message: string) {
    super(message, 409, { code: "episode_closed" });
  }
}

/**
 * Stores a finding (`POST /api/conditions/findings`). The episode must still be the key's open one
 * and the basis one of its notifications; else 409 `episode_closed` (the condition resolved or
 * reopened while the worker ran).
 */
export function insertFinding(f: ConditionFindingSubmit): number {
  const episode = openEpisode(f.condition_key);
  if (!episode || episode.episode_message_id !== f.episode_message_id) {
    throw new EpisodeClosedError(`condition ${f.condition_key}: episode ${f.episode_message_id} is not the open one`);
  }
  const basis = db
    .prepare(`SELECT id FROM app_messages WHERE id = ? AND condition_key = ? AND id >= ?`)
    .get(f.basis_message_id, f.condition_key, f.episode_message_id) as { id: number } | undefined;
  if (!basis) throw new EpisodeClosedError(`condition ${f.condition_key}: notification ${f.basis_message_id} is not of this episode`);
  return Number(
    db
      .prepare(
        `INSERT INTO condition_findings (condition_key, episode_message_id, basis_message_id, job_id, verdict, confidence, summary,
           evidence_json, options_json, questions_json, missing_evidence, expect_by, answers_seen_json, model, disclosure,
           reproduced, reproduction_json, snapshot_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        f.condition_key,
        f.episode_message_id,
        f.basis_message_id,
        f.job_id,
        f.verdict,
        f.confidence,
        f.summary,
        JSON.stringify(f.evidence),
        JSON.stringify(f.options),
        JSON.stringify(f.questions),
        f.missing_evidence,
        f.expect_by,
        JSON.stringify(f.answers_seen),
        f.model,
        f.disclosure,
        f.reproduced == null ? null : f.reproduced ? 1 : 0,
        f.reproduction == null ? null : JSON.stringify(f.reproduction),
        f.snapshot_at
      ).lastInsertRowid
  );
}

function findingRow(id: number): FindingRow {
  const row = db.prepare(`SELECT ${FINDING_COLUMNS} FROM condition_findings WHERE id = ?`).get(id) as FindingRow | undefined;
  if (!row) throw new InputError(`no finding ${id}`, 404);
  return row;
}

/** A stored finding, as the client reads it. */
export function findingById(id: number): ConditionFindingDto {
  return toDto(findingRow(id));
}

/** The findings of a key, newest first. */
export function findingsOfKey(key: string): ConditionFindingDto[] {
  const rows = db.prepare(`SELECT ${FINDING_COLUMNS} FROM condition_findings WHERE condition_key = ? ORDER BY id DESC`).all(key) as FindingRow[];
  return rows.map(toDto);
}

/** The newest finding of an episode, or null. */
export function latestFindingOfEpisode(episodeMessageId: number): ConditionFindingDto | null {
  const row = db
    .prepare(`SELECT ${FINDING_COLUMNS} FROM condition_findings WHERE episode_message_id = ? ORDER BY id DESC LIMIT 1`)
    .get(episodeMessageId) as FindingRow | undefined;
  return row ? toDto(row) : null;
}

function toDto(r: FindingRow): ConditionFindingDto {
  const what = `condition_findings ${r.id}`;
  const newest = db
    .prepare(`SELECT MAX(id) AS id FROM app_messages WHERE kind = 'notification' AND condition_key = ?`)
    .get(r.condition_key) as { id: number | null };
  const answered = db
    .prepare(`SELECT DISTINCT question_id FROM condition_answers WHERE finding_id = ? AND question_id IS NOT NULL`)
    .all(r.id) as { question_id: string }[];
  const reviews = db
    .prepare(`SELECT option_id, kind, status FROM condition_fix_reviews WHERE finding_id = ? ORDER BY option_id`)
    .all(r.id) as ConditionFindingDto["reviews"];
  const options = parseJsonWith(optionsSchema, r.options_json, `${what} options`);
  return {
    id: r.id,
    condition_key: r.condition_key,
    episode_message_id: r.episode_message_id,
    basis_message_id: r.basis_message_id,
    job_id: r.job_id,
    verdict: r.verdict,
    confidence: r.confidence,
    summary: r.summary,
    evidence: parseJsonWith(evidenceSchema, r.evidence_json, `${what} evidence`),
    options,
    questions: parseJsonWith(questionsSchema, r.questions_json, `${what} questions`),
    missing_evidence: r.missing_evidence,
    expect_by: r.expect_by,
    answers_seen: parseJsonWith(idsSchema, r.answers_seen_json, `${what} answers_seen`),
    answered_question_ids: answered.map((a) => a.question_id),
    model: r.model,
    disclosure: r.disclosure,
    reproduced: r.reproduced == null ? null : r.reproduced === 1,
    reproduction: r.reproduction_json == null ? null : parseJsonWith(triageReproductionSchema, r.reproduction_json, `${what} reproduction`),
    snapshot_at: r.snapshot_at,
    created_at: r.created_at,
    applied_option: r.applied_option,
    applied_at: r.applied_at,
    applied_by: r.applied_by,
    confirmed_at: r.confirmed_at,
    unconfirmed_at: r.unconfirmed_at,
    undone_at: r.undone_at,
    dismissed_at: r.dismissed_at,
    disclosure_choice: r.disclosure_choice,
    stale: newest.id != null && newest.id > r.basis_message_id,
    can_undo: r.applied_at != null && r.undone_at == null && fixWritesIntact(r),
    reviews,
    accounts: accountsOfOptions(options),
    // A rules finding keeps a shadow record only for a template fix it would have prepared (a broker mail's).
    shadow: r.job_id == null ? null : shadowOf(r.condition_key, r.job_id),
  };
}

/** The shadow record a job kept for a key, or null (none kept, or pruned). */
function shadowOf(key: string, jobId: number): ConditionFindingDto["shadow"] {
  const record = shadowRecordsOfJob(jobId).find((s) => s.key === key && s.files.includes("prompt.md"));
  return record == null ? null : { job_id: record.job_id, name: record.name };
}

/** The accounts the options' actions name: each action's own and its counterpart. */
function accountsOfOptions(options: TriageOption[]): ConditionFindingDto["accounts"] {
  const ids = new Set<number>();
  for (const o of options) {
    for (const a of o.actions) {
      if (isFactAction(a)) continue;
      ids.add(a.account_id);
      const counterpart = a.body.counterpart_account_id;
      if (typeof counterpart === "number") ids.add(counterpart);
    }
  }
  if (ids.size === 0) return [];
  const list = [...ids];
  return db
    .prepare(`SELECT id, name, equity_ticker AS ticker FROM accounts WHERE id IN (${list.map(() => "?").join(", ")}) ORDER BY id`)
    .all(...list) as ConditionFindingDto["accounts"];
}

/**
 * Every movement the applied fix wrote is still on file (a fold or a hand delete cascades its record
 * away), and every fact it set is still what it wrote.
 */
function fixWritesIntact(r: FindingRow): boolean {
  if (r.applied_result_json == null) return false;
  const applied = parseJsonWith(appliedResultSchema, r.applied_result_json, `condition_findings ${r.id} applied_result`);
  const written = applied.movement_ids;
  const factCount = applied.facts?.length ?? 0;
  if (written.length === 0 && factCount === 0) return false;
  const kept = db.prepare(`SELECT COUNT(*) AS n FROM condition_fix_movements WHERE finding_id = ?`).get(r.id) as { n: number };
  if (kept.n !== written.length) return false;
  const facts = factWritesOf(r.id);
  return facts.length === factCount && factWritesIntact(facts);
}

/** What an apply stores on its finding: the movements it wrote, and the facts it set (an option of facts). */
export const appliedResultSchema = z
  .object({
    movement_ids: z.array(z.number().int().positive()),
    facts: z.array(z.object({ action_kind: z.string(), subject: z.string() }).strict()).optional(),
  })
  .strict();

/** «Dismiss»: the user set the finding aside. */
export function dismissFinding(id: number): ConditionFindingDto {
  const r = findingRow(id);
  if (r.dismissed_at == null) db.prepare(`UPDATE condition_findings SET dismissed_at = datetime('now') WHERE id = ?`).run(id);
  return findingById(id);
}

/** The user's choice on a finding that did not reproduce (§2.5): look locally, or let the model see real data. */
export function chooseDisclosure(id: number, level: "local" | "real"): ConditionFindingDto {
  const r = findingRow(id);
  if (r.reproduced !== 0) throw new InputError(`finding ${id} reproduced: no disclosure to choose`, 409);
  db.prepare(`UPDATE condition_findings SET disclosure_choice = ?, disclosure_chosen_at = datetime('now') WHERE id = ?`).run(level, id);
  return findingById(id);
}

/** A finding still waiting for an answer to one of its blocking questions. */
export function blockingQuestionsUnanswered(f: ConditionFindingDto): boolean {
  return f.questions.some((q) => q.blocks && !f.answered_question_ids.includes(q.id));
}

/** Stores the user's answers (and a free note). The finding, when named, must be of that key. */
export function insertAnswers(input: ConditionAnswersInput): ConditionAnswerDto[] {
  if (input.finding_id != null) {
    const r = findingRow(input.finding_id);
    if (r.condition_key !== input.condition_key) throw new InputError(`finding ${input.finding_id} is not of ${input.condition_key}`);
    const qids = new Set(parseJsonWith(questionsSchema, r.questions_json, `condition_findings ${r.id} questions`).map((q: { id: string }) => q.id));
    for (const a of input.answers) {
      if (a.question_id != null && !qids.has(a.question_id)) throw new InputError(`finding ${r.id} has no question ${a.question_id}`);
    }
  } else if (input.answers.some((a) => a.question_id != null)) {
    throw new InputError("an answer to a question names its finding");
  }
  const ins = db.prepare(`INSERT INTO condition_answers (condition_key, finding_id, question_id, answer) VALUES (?, ?, ?, ?) RETURNING id`);
  const ids = db.transaction(() =>
    input.answers.map((a) => (ins.get(input.condition_key, input.finding_id, a.question_id, a.text) as { id: number }).id)
  )();
  return answersOfKey(input.condition_key).filter((a) => ids.includes(a.id));
}

/** The user's answers on a key, oldest first. */
export function answersOfKey(key: string): ConditionAnswerDto[] {
  return db
    .prepare(`SELECT id, finding_id, question_id, answer, created_at FROM condition_answers WHERE condition_key = ? ORDER BY id`)
    .all(key) as ConditionAnswerDto[];
}

export type TriageAttemptOutcome = "no_answer" | "not_reached" | "yielded" | "skipped" | "failed";

/** A job took the condition up and ended without a finding. */
export function recordTriageAttempt(a: { key: string; episodeMessageId: number; jobId: number | null; outcome: TriageAttemptOutcome; detail: string | null }): void {
  db.prepare(
    `INSERT INTO condition_triage_attempts (condition_key, episode_message_id, job_id, outcome, detail) VALUES (?, ?, ?, ?, ?)`
  ).run(a.key, a.episodeMessageId, a.jobId, a.outcome, a.detail);
}

/** Attempts on an episode that count toward the cap: those that ended without an answer from the model. */
export function failedAttemptsOfEpisode(episodeMessageId: number): number {
  return (
    db
      .prepare(`SELECT COUNT(*) AS n FROM condition_triage_attempts WHERE episode_message_id = ? AND outcome IN ('no_answer', 'failed')`)
      .get(episodeMessageId) as { n: number }
  ).n;
}

/** When a job last took the episode up and skipped it, null when none did. */
export function lastSkippedAtOfEpisode(episodeMessageId: number): string | null {
  return (
    db
      .prepare(`SELECT MAX(created_at) AS at FROM condition_triage_attempts WHERE episode_message_id = ? AND outcome = 'skipped'`)
      .get(episodeMessageId) as { at: string | null }
  ).at;
}
