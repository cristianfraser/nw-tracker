/**
 * The demo's condition triage history (docs/demo-triage-plan.md, phase 1): what the 07:40 Chile pick
 * and the triage worker would have recorded each morning of the generated ingest history, written
 * inside that history's day loop right after the 07:30 hourly, so each pick sees the conditions the
 * runs before it left open.
 *
 * Through the real path: the pick (`runConditionTriagePick`, which queues the `condition.triage`
 * job only when a condition is due), the claim, the job's targets (`triageTargetsOfJob`), each
 * target's coded rules as of the job's instant (`rulesTriage`, the worker child's own path) and the
 * stored finding (`insertFinding`, after the contract's schema). A `rules`-tier condition no rule
 * decides gets the «no coded rule fits» finding, as the worker writes it. A `synthetic`-tier one no
 * rule decides would go on to a reproduction and the model, which the demo does not run: its outcome
 * says so, and no finding is stored.
 *
 * The job is completed with `completeJob` and its non-finding outcomes recorded as attempts — what
 * `completeClaimedJob` does for a triage job — without that path's sweep of the triage work folder,
 * which is the live worker's folder on a machine that runs one. Rows the writers stamp with the wall
 * clock are re-dated to the job's instants, as `ingestHistory.ts` does.
 */
import { conditionFindingSubmitSchema, triageFamilySpecOf, type ConditionTriageJobResult } from "nw-tracker-contracts/requests/conditionFindings";
import { chileCalendarAddDays, chileWallClockAt, dateAtTimeZoneWallClock } from "../chileDate.js";
import { accountOrNull, brokerCashAccountIdIn } from "../brokerAdapter.js";
import { brokerBalanceConditionKey } from "../brokerBalances.js";
import { db } from "../db.js";
import { findingById, insertFinding, openEpisode, recordTriageAttempt } from "../conditionTriage/findings.js";
import { noRuleFitsDraft } from "../conditionTriage/investigate/noRuleFits.js";
import { rulesTriage } from "../conditionTriage/investigate/rulesTriage.js";
import { CONDITION_TRIAGE_KIND, runConditionTriagePick, triageTargetsOfJob } from "../conditionTriage/triageQueue.js";
import { claimJob, completeJob, heartbeatJob, queuedByDedupeKey } from "../jobQueue.js";
import type { Ymd } from "./person.js";
import type { Rng } from "./rng.js";

/** The worker's own window (`WINDOW_DAYS`, scripts/conditionTriage/worker.ts). */
const WINDOW_DAYS = 30;
/** The worker the demo's jobs are claimed by, named as the real agent names itself. */
const DEMO_TRIAGE_WORKER = "condition-triage@demo";
/** What a synthetic-tier condition no rule decides records on the demo. */
const NOT_SIMULATED = "not simulated on the demo: a rule did not decide it, and the reproduction and the model do not run here";

function sqliteUtc(d: Date): string {
  return d.toISOString().slice(0, 19).replace("T", " ");
}

type Outcome = ConditionTriageJobResult["conditions"][number];

/**
 * The 07:40 pick of `ymd` and, when it queued a job, the worker's run of it. `r` is the day's own
 * stream for the triage (the worker's claim delay and each condition's seconds), so the ingest
 * history's draws never move.
 */
export function writeTriagePick(ymd: Ymd, r: Rng): void {
  const pickAt = dateAtTimeZoneWallClock(ymd, 7, 40, "America/Santiago");
  if (runConditionTriagePick(pickAt) === "nothing to triage") return;
  const job = queuedByDedupeKey(CONDITION_TRIAGE_KIND);
  if (job == null) throw new Error(`demo triage: the ${ymd} pick queued no job`);

  // The worker agent polls every minute.
  const start = new Date(pickAt.getTime() + r.int(5, 58) * 1000);
  if (!claimJob(job.id, DEMO_TRIAGE_WORKER, start)) throw new Error(`demo triage: job ${job.id} could not be claimed`);
  const targets = triageTargetsOfJob(job, start);
  const firstAttempt = (db.prepare(`SELECT COALESCE(MAX(id), 0) AS id FROM condition_triage_attempts`).get() as { id: number }).id;

  let at = new Date(start.getTime() + r.int(4, 9) * 1000); // the snapshot
  const conditions: Outcome[] = [];
  for (const [i, t] of targets.entries()) {
    heartbeatJob(job.id, at, `condition ${i + 1} of ${targets.length}`);
    at = new Date(at.getTime() + r.int(1, 4) * 1000);
    const tier = triageFamilySpecOf(t.key)?.tier;
    const ruled = rulesTriage(t.key, WINDOW_DAYS, at);
    if (ruled.draft == null && tier !== "rules") {
      conditions.push({ key: t.key, episode_message_id: t.episode_message_id, outcome: "skipped", detail: NOT_SIMULATED });
      continue;
    }
    const draft = ruled.draft ?? noRuleFitsDraft(ruled.missing_evidence);
    const id = insertFinding(
      conditionFindingSubmitSchema.parse({
        ...draft,
        condition_key: t.key,
        episode_message_id: t.episode_message_id,
        basis_message_id: t.newest_message_id,
        job_id: job.id,
        snapshot_at: start.toISOString(),
        answers_seen: ruled.answers_seen,
      })
    );
    db.prepare(`UPDATE condition_findings SET created_at = ? WHERE id = ?`).run(sqliteUtc(at), id);
    conditions.push({ key: t.key, episode_message_id: t.episode_message_id, outcome: "finding", detail: ruled.draft == null ? "rules: no coded rule fits" : `rules: ${draft.verdict}` });
  }

  const finished = new Date(at.getTime() + r.int(1, 3) * 1000);
  const result: ConditionTriageJobResult = { conditions, yielded: false, failure: null };
  completeJob(job.id, { ok: true, result, error: null }, finished);
  for (const c of conditions) {
    if (c.outcome !== "finding") recordTriageAttempt({ key: c.key, episodeMessageId: c.episode_message_id, jobId: job.id, outcome: c.outcome, detail: c.detail });
  }
  db.prepare(`UPDATE condition_triage_attempts SET created_at = ? WHERE id > ?`).run(sqliteUtc(finished), firstAttempt);
  if (conditions.length !== targets.length) throw new Error(`demo triage: job ${job.id} lost a condition`);
}

/**
 * The story the triage history must tell (docs/demo-triage-plan.md, S2), checked on the finished
 * history: the night before last's bank session failed, the next morning's pick stored a transient
 * finding on its unit, and last night's run passed it, resolving the condition by the day the
 * finding expected. Throws with what is off.
 */
export function assertDemoTriageStory(today: Ymd, historyDays: number): void {
  if (historyDays < 2) return;
  const morning = chileCalendarAddDays(today, -1);
  const rows = db
    .prepare(
      `SELECT f.id, f.condition_key, f.expect_by, f.created_at, m.resolved_at
       FROM condition_findings f JOIN app_messages m ON m.id = f.episode_message_id
       WHERE f.verdict = 'transient' AND f.condition_key LIKE 'ingest-unit:nightly:%'`
    )
    .all() as { id: number; condition_key: string; expect_by: string | null; created_at: string; resolved_at: string | null }[];
  const story = rows.filter((r) => chileWallClockAt(new Date(`${r.created_at.replace(" ", "T")}Z`)).ymd === morning);
  const problem = (why: string) => new Error(`demo triage story: ${why}`);
  const [f, ...more] = story;
  if (f == null || more.length > 0) throw problem(`expected one transient finding on a nightly unit the morning of ${morning}, found ${story.length}`);
  if (f.resolved_at == null) throw problem(`${f.condition_key} is still open: last night's run did not pass it`);
  const resolvedDay = chileWallClockAt(new Date(`${f.resolved_at.replace(" ", "T")}Z`)).ymd;
  if (f.expect_by == null || resolvedDay > f.expect_by) throw problem(`${f.condition_key} resolved on ${resolvedDay}, after the finding's expect_by ${f.expect_by}`);
  assertIbkrFixWaits(morning, problem);
}

/**
 * S1 (`ibkrCashStory.ts`), when the person holds an IBKR account: the morning's pick stored the
 * coded rule's data fix for IBKR's cash, its one option proved to close the difference, and the
 * condition is still open, the fix waiting.
 */
function assertIbkrFixWaits(morning: Ymd, problem: (why: string) => Error): void {
  const cash = accountOrNull(() => brokerCashAccountIdIn("ibkr", "usd"));
  if (cash == null) return;
  const key = brokerBalanceConditionKey(cash, "usd");
  const ids = db.prepare(`SELECT id FROM condition_findings WHERE condition_key = ? ORDER BY id`).all(key) as { id: number }[];
  const [only, ...more] = ids;
  if (only == null || more.length > 0) throw problem(`expected one finding on ${key}, found ${ids.length}`);
  const f = findingById(only.id);
  const made = chileWallClockAt(new Date(`${f.created_at.replace(" ", "T")}Z`)).ymd;
  if (made !== morning) throw problem(`${key}'s finding was made on ${made}, not the morning of ${morning}`);
  if (f.verdict !== "data_fix") throw problem(`${key}'s finding is ${f.verdict}, not data_fix`);
  const [option, ...others] = f.options;
  if (option == null || others.length > 0 || option.actions.length !== 1 || option.proof?.within_tolerance !== true) {
    throw problem(`${key}'s finding does not carry one proved option that closes the difference`);
  }
  if (openEpisode(key)?.episode_message_id !== f.episode_message_id) throw problem(`${key} is no longer open: its fix should be waiting`);
}
