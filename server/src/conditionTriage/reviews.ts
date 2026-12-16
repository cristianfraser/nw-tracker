/**
 * Fix reviews (docs/condition-triage-plan.md §4.6, §4.7): what a fix changes, measured on a copy of
 * the real data, kept in `condition_fix_reviews` with its captures in `<triage dir>/reviews/<finding id>/`
 * (real figures: never the repo, `cfraser/` or the backups). The worker builds them; the server
 * stores, serves and prunes them.
 */
import fs from "node:fs";
import path from "node:path";
import type { ConditionFixReviewDto } from "nw-tracker-contracts/dto";
import { conditionFixReviewSubmitSchema, type ConditionFixReviewSubmit, type ConditionReviewRequest, type TriageOptionId } from "nw-tracker-contracts/requests/conditionFindings";
import { db } from "../db.js";
import { InputError } from "../inputError.js";
import { parseJsonWith } from "nw-tracker-contracts/formats/json";
import { conditionTriageDir } from "./triageDir.js";

/** A prepared branch (and its review) not taken within this many days is deleted (§4.5). */
export const REVIEW_KEEP_DAYS = 14;

type ReviewRow = {
  finding_id: number;
  condition_key: string;
  option_id: TriageOptionId;
  kind: "code" | "data";
  status: "building" | "ready" | "failed";
  branch: string | null;
  explanation_json: string | null;
  predicted_json: string | null;
  measured_json: string | null;
  judge_json: string | null;
  files_json: string;
  diff_text: string | null;
  error: string | null;
  acknowledged_at: string | null;
};

const storedSchema = conditionFixReviewSubmitSchema.pick({ explanation: true, predicted: true, measured: true, judge: true, captures: true });

/** The folder of one finding's captures. */
export function reviewFolder(findingId: number): string {
  return path.join(conditionTriageDir(), "reviews", String(findingId));
}

function reviewRow(findingId: number, optionId: TriageOptionId): ReviewRow | undefined {
  return db
    .prepare(
      `SELECT r.finding_id, f.condition_key, r.option_id, r.kind, r.status, r.branch, r.explanation_json, r.predicted_json, r.measured_json,
              r.judge_json, r.files_json, r.diff_text, r.error, r.acknowledged_at
         FROM condition_fix_reviews r JOIN condition_findings f ON f.id = r.finding_id
        WHERE r.finding_id = ? AND r.option_id = ?`
    )
    .get(findingId, optionId) as ReviewRow | undefined;
}

export function reviewIsBuilding(findingId: number, optionId: TriageOptionId): boolean {
  return reviewRow(findingId, optionId)?.status === "building";
}

const sameField = (a: { endpoint: string; path: string }, b: { endpoint: string; path: string }) => a.endpoint === b.endpoint && a.path === b.path;

/** The commands «Take the fix» copies: fetch the prepared branch from the triage clone, then cherry-pick it (§4.5). */
function takeCommands(branch: string): string[] | null {
  const remote = process.env.CONDITION_TRIAGE_CLONE_REMOTE;
  if (!remote) return null;
  return [`git fetch ${remote} ${branch}:${branch}`, `git switch main && git cherry-pick main..${branch}`];
}

function toDto(r: ReviewRow): ConditionFixReviewDto {
  const sh = storedSchema.shape;
  const predicted = r.predicted_json == null ? [] : parseJsonWith(sh.predicted, r.predicted_json, "condition_fix_reviews.predicted_json");
  const measured = r.measured_json == null ? [] : parseJsonWith(sh.measured, r.measured_json, "condition_fix_reviews.measured_json");
  return {
    finding_id: r.finding_id,
    condition_key: r.condition_key,
    option_id: r.option_id,
    kind: r.kind,
    status: r.status,
    branch: r.branch,
    explanation: r.explanation_json == null ? null : parseJsonWith(sh.explanation, r.explanation_json, "condition_fix_reviews.explanation_json"),
    predicted,
    measured: measured.map((m) => ({ ...m, predicted: predicted.some((p) => sameField(p, m)) })),
    predicted_not_moved: predicted.filter((p) => !measured.some((m) => sameField(p, m))),
    judge: r.judge_json == null ? null : parseJsonWith(sh.judge, r.judge_json, "condition_fix_reviews.judge_json"),
    captures: parseJsonWith(storedSchema.shape.captures, r.files_json, "condition_fix_reviews.files_json"),
    diff_text: r.diff_text,
    error: r.error,
    acknowledged_at: r.acknowledged_at,
    take_commands: r.kind === "code" && r.status === "ready" && r.branch ? takeCommands(r.branch) : null,
  };
}

export function reviewOf(findingId: number, optionId: TriageOptionId): ConditionFixReviewDto {
  const r = reviewRow(findingId, optionId);
  if (!r) throw new InputError(`finding ${findingId} has no review of option ${optionId}`, 404);
  return toDto(r);
}

/**
 * The user opened an option whose review is not built (§4.7): a `building` row, which the next triage
 * job builds. A failed one is built again; one building or ready is left as it is.
 */
export function markReviewBuilding(findingId: number, optionId: TriageOptionId, kind: "code" | "data"): boolean {
  const r = reviewRow(findingId, optionId);
  if (r && r.status !== "failed") return false;
  db.prepare(
    `INSERT INTO condition_fix_reviews (finding_id, option_id, kind, status) VALUES (?, ?, ?, 'building')
       ON CONFLICT (finding_id, option_id) DO UPDATE SET status = 'building', error = NULL, kind = excluded.kind, created_at = datetime('now')`
  ).run(findingId, optionId, kind);
  return true;
}

/** The worker stores a review it built (or could not build). Every capture it names must be a file in the review's folder. */
export function storeReview(findingId: number, input: ConditionFixReviewSubmit): ConditionFixReviewDto {
  const folder = reviewFolder(findingId);
  for (const c of input.captures) {
    const file = path.join(folder, c.name);
    if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) throw new InputError(`capture ${c.name} is not a file in the review's folder`);
  }
  if (input.kind === "code" && input.status === "ready" && input.branch == null) throw new InputError("a ready code review names its branch");
  db.prepare(
    `INSERT INTO condition_fix_reviews
       (finding_id, option_id, kind, status, branch, explanation_json, predicted_json, measured_json, judge_json, files_json, diff_text, error)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (finding_id, option_id) DO UPDATE SET
       kind = excluded.kind, status = excluded.status, branch = excluded.branch, explanation_json = excluded.explanation_json,
       predicted_json = excluded.predicted_json, measured_json = excluded.measured_json, judge_json = excluded.judge_json,
       files_json = excluded.files_json, diff_text = excluded.diff_text, error = excluded.error, acknowledged_at = NULL`
  ).run(
    findingId,
    input.option_id,
    input.kind,
    input.status,
    input.branch,
    input.explanation == null ? null : JSON.stringify(input.explanation),
    JSON.stringify(input.predicted),
    JSON.stringify(input.measured),
    input.judge == null ? null : JSON.stringify(input.judge),
    JSON.stringify(input.captures),
    input.diff_text,
    input.error
  );
  return reviewOf(findingId, input.option_id);
}

/** «I've seen this» on a review whose measurement moved what the explanation did not predict (§4.6). */
export function acknowledgeReview(findingId: number, optionId: TriageOptionId): ConditionFixReviewDto {
  const r = reviewRow(findingId, optionId);
  if (!r || r.status !== "ready") throw new InputError(`finding ${findingId} has no ready review of option ${optionId}`, 404);
  db.prepare(`UPDATE condition_fix_reviews SET acknowledged_at = datetime('now') WHERE finding_id = ? AND option_id = ?`).run(findingId, optionId);
  return reviewOf(findingId, optionId);
}

/**
 * The file a review's capture names, for `GET /api/conditions/findings/:id/review/files/:name`: only a
 * name listed in one of the finding's review rows, resolved inside its folder (never a client path).
 */
export function reviewCaptureFile(findingId: number, name: string): string {
  const rows = db.prepare(`SELECT files_json FROM condition_fix_reviews WHERE finding_id = ?`).all(findingId) as { files_json: string }[];
  const listed = rows.some((r) => parseJsonWith(storedSchema.shape.captures, r.files_json, "condition_fix_reviews.files_json").some((c) => c.name === name));
  if (!listed) throw new InputError(`finding ${findingId} lists no capture ${name}`, 404);
  const folder = fs.realpathSync(reviewFolder(findingId));
  const file = fs.realpathSync(path.join(folder, name));
  if (path.dirname(file) !== folder || !fs.statSync(file).isFile()) throw new InputError(`capture ${name} is not a file in the review's folder`, 404);
  return file;
}

/** Reviews a job was asked for and ended without: failed, with why. */
export function failReviewsLeftBuilding(reviews: readonly ConditionReviewRequest[], why: string): void {
  const stmt = db.prepare(`UPDATE condition_fix_reviews SET status = 'failed', error = ? WHERE finding_id = ? AND option_id = ? AND status = 'building'`);
  for (const r of reviews) stmt.run(why, r.finding_id, r.option_id);
}

/**
 * Reviews older than `REVIEW_KEEP_DAYS`, and those whose finding's fix was confirmed, go with their
 * folder (the prepared branch in the triage clone is the worker's to delete).
 */
export function pruneReviews(): number {
  const gone = db
    .prepare(
      `SELECT DISTINCT r.finding_id AS id FROM condition_fix_reviews r JOIN condition_findings f ON f.id = r.finding_id
        WHERE r.created_at < datetime('now', ?) OR f.confirmed_at IS NOT NULL`
    )
    .all(`-${REVIEW_KEEP_DAYS} days`) as { id: number }[];
  for (const g of gone) {
    db.prepare(`DELETE FROM condition_fix_reviews WHERE finding_id = ?`).run(g.id);
    fs.rmSync(reviewFolder(g.id), { recursive: true, force: true });
  }
  return gone.length;
}
