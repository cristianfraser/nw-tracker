/**
 * The condition triage worker (docs/condition-triage-plan.md §1.3, §2, §3.3, §4.7): claims one
 * `condition.triage` job over the server's HTTP API, takes up each condition its snapshot names and
 * builds the fix reviews asked for, then completes the job with what became of each.
 *
 * Per condition: the coded rules on the work copy; else a synthetic reproduction (up to three seeds,
 * then one with the window widened), checked for leaks; when it does not reproduce, a «could not
 * reproduce» finding; when it does, one model call over the reproduction (sent only with
 * `send` on: the shadow fortnight of §5 records what it would have sent), mapped back to the real
 * rows and proved on the work copy. Never imports `db.ts`: everything that reads a database runs in
 * a child (`child.ts`) on a copy in the triage's work folder.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { parseJsonWith } from "nw-tracker-contracts/formats/json";
import {
  conditionFindingSubmitSchema,
  conditionTriageSnapshotResponseSchema,
  triageFamilyOf,
  type ConditionFindingSubmit,
  type ConditionFixReviewSubmit,
  type ConditionTriageJobResult,
  type ConditionTriageSnapshotResponse,
  type TriageOption,
  type TriageReproduction,
} from "nw-tracker-contracts/requests/conditionFindings";
import type { ConditionSlice } from "../../src/conditionTriage/investigate/slice.js";
import type { FindingDraft } from "../../src/conditionTriage/investigate/explain.js";
import type { TriageBundle } from "../../src/conditionTriage/investigate/bundle.js";
import type { VerdictSignature } from "../../src/conditionTriage/investigate/signature.js";
import { assertNoPersonalFiles, assertWorkDatabase } from "./guards.js";
import type { ChildRequest } from "./child.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const serverDir = path.resolve(here, "..", "..");

type Target = ConditionTriageSnapshotResponse["targets"][number];
type ConditionOutcome = ConditionTriageJobResult["conditions"][number];

/** One model call's answer: the structured output, or why there is none. */
/**
 * What a model call came to: an answer, a failure of this call (no answer for the condition), or a
 * fatal failure no other condition would escape either (no token, no CLI), which fails the job (§1.6).
 */
export type ModelAnswer = { structured: unknown } | { failure: string } | { fatal: string };

/** A failure of the whole job, not of one condition. */
class TriageJobFatal extends Error {}

/** Runs the CLI over a call folder (prompt.md, schema.json, deny.json, the reproduction). */
export type ModelRunner = (callDir: string) => Promise<ModelAnswer>;

export type WorkerOptions = {
  baseUrl: string;
  worker: string;
  /** The server's triage folder (its `work/` holds the snapshot, the copies and the reproductions). */
  triageDir: string;
  repoRoot: string;
  /** The live database (the main checkout's), which no work path may resolve to. */
  liveDb: string;
  /** The synthetic person each reproduction is a copy of. */
  reproBase: string;
  /** Where a call's folder goes (the triage user's handoff folder in production). */
  handoffDir: string;
  /** Absolute paths the CLI's read tools are denied (the main checkout, its data). */
  denyPaths: string[];
  runModel: ModelRunner;
  /** Off: a verified reproduction is recorded as what would have been sent (§5 shadow). */
  send: boolean;
  model: string;
  /** The job's time cap; conditions after it are `not_reached`. */
  capMs: number;
  heartbeatMs: number;
  log: (line: string) => void;
};

const WINDOW_DAYS = 30;
const WIDENED_DAYS = 90;
const SEEDS = [1, 2, 3];

// ---------------------------------------------------------------- HTTP

class HttpRefusal extends Error {
  constructor(
    readonly status: number,
    readonly body: string
  ) {
    super(`HTTP ${status}: ${body.slice(0, 300)}`);
  }
}

async function call<S extends z.ZodType>(opts: WorkerOptions, method: string, url: string, body: unknown, schema: S): Promise<z.output<S>> {
  const res = await fetch(`${opts.baseUrl}${url}`, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new HttpRefusal(res.status, text);
  return parseJsonWith(schema, text, `${method} ${url}`);
}

const claimSchema = z.object({ job: z.object({ id: z.number().int() }).passthrough().nullable(), waiting: z.string().nullable() }).passthrough();
const okSchema = z.object({}).passthrough();
const findingPostSchema = z.object({ id: z.number().int(), auto: z.unknown() }).passthrough();

// ---------------------------------------------------------------- children

function tsxBinary(): string {
  const candidates = [path.join(serverDir, "..", "node_modules", ".bin", "tsx"), path.join(serverDir, "node_modules", ".bin", "tsx")];
  const found = candidates.find((p) => fs.existsSync(p));
  if (!found) throw new Error(`condition triage: tsx not found (looked in ${candidates.join(", ")})`);
  return found;
}

const childResponseSchema = z.union([z.object({ ok: z.literal(true), result: z.unknown() }), z.object({ ok: z.literal(false), error: z.string() })]);

let childCount = 0;

/** Runs one request in a child on `dbFile` (a copy in the work folder); its result, or throws its error. */
async function runChild(opts: WorkerOptions, dbFile: string, request: ChildRequest): Promise<unknown> {
  const work = path.join(opts.triageDir, "work");
  childCount += 1;
  const req = path.join(work, `child-${process.pid}-${childCount}.req.json`);
  const res = path.join(work, `child-${process.pid}-${childCount}.res.json`);
  fs.writeFileSync(req, JSON.stringify(request));
  try {
    const code = await new Promise<number>((resolve, reject) => {
      const child = spawn(tsxBinary(), [path.join(here, "child.ts"), req, res], {
        cwd: serverDir,
        // An explicit environment: never the caller's (a test's VITEST, a shell's keys).
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          HOME: process.env.HOME ?? "/",
          NW_TRACKER_TEST_DB: dbFile,
          NW_CONDITION_TRIAGE_DIR: opts.triageDir,
          CONDITION_TRIAGE_LIVE_DB: opts.liveDb,
          BACKGROUND_JOBS_ENABLED: "0",
          NW_TRACKER_ROOT_DOTENV: "0",
        },
        stdio: ["ignore", "inherit", "inherit"],
      });
      child.on("error", reject);
      child.on("exit", (c) => resolve(c ?? 1));
    });
    if (!fs.existsSync(res)) throw new Error(`condition triage child (${request.mode}) exited ${code} without an answer`);
    const out = parseJsonWith(childResponseSchema, fs.readFileSync(res, "utf8"), `child ${request.mode} answer`);
    if (!out.ok) throw new Error(`condition triage child (${request.mode}): ${out.error}`);
    return out.result;
  } finally {
    fs.rmSync(req, { force: true });
    fs.rmSync(res, { force: true });
  }
}

// The children's answers, held to the fields the worker reads.
const sliceSchema = z.custom<ConditionSlice>((v) => typeof v === "object" && v != null && "family" in v && "reads" in v, "a slice");
const draftSchema = z.custom<FindingDraft>((v) => typeof v === "object" && v != null && "verdict" in v && "options" in v, "a finding draft");
const investigateSchema = z.object({ slice: sliceSchema, explanation_class: z.string(), draft: draftSchema.nullable() }).strict();
const reproduceSchema = z
  .object({
    verification: z
      .object({
        reproduced: z.boolean(),
        real_signature: z.custom<VerdictSignature>((v) => typeof v === "object" && v != null),
        synthetic_signature: z.custom<VerdictSignature>((v) => typeof v === "object" && v != null).nullable(),
        differs_in: z.array(z.string()),
      })
      .strict(),
    leaks: z.array(z.string()),
    bundle: z.custom<TriageBundle>((v) => typeof v === "object" && v != null).nullable(),
  })
  .strict();
const mapSchema = z.object({ draft: draftSchema.nullable(), refused: z.string().nullable() }).strict();
const reviewSchema = z
  .object({ judge: z.object({ before_diff: z.number(), after_diff: z.number(), within_tolerance: z.boolean() }).nullable(), error: z.string().nullable() })
  .strict();

/** A clone of `from` at `to` (APFS clone where the volume has it). */
function cloneFile(from: string, to: string): void {
  fs.rmSync(to, { force: true });
  fs.copyFileSync(from, to, fs.constants.COPYFILE_FICLONE);
}

// ---------------------------------------------------------------- the job

/** One claimed job, start to completion. Returns the job's id, or null when none was granted. */
export async function runTriageWorker(opts: WorkerOptions): Promise<number | null> {
  const claim = await call(opts, "POST", "/api/jobs/claim", { kind: "condition.triage", worker: opts.worker }, claimSchema);
  if (claim.job == null) {
    opts.log(`no triage job to run (${claim.waiting ?? "none queued"})`);
    return null;
  }
  const jobId = claim.job.id;
  let progress = "snapshot";
  const beat = setInterval(() => {
    call(opts, "POST", `/api/jobs/${jobId}/heartbeat`, { progress }, okSchema).catch((err: unknown) => opts.log(`heartbeat failed: ${String(err)}`));
  }, opts.heartbeatMs);
  const conditions: ConditionOutcome[] = [];
  try {
    // Checked once a job is claimed, so a refusal fails that job and raises its condition (§1.6).
    assertNoPersonalFiles(opts.repoRoot);
    const snap = await call(opts, "POST", "/api/conditions/triage/snapshot", { job_id: jobId }, conditionTriageSnapshotResponseSchema);
    const liveDb = opts.liveDb;
    assertWorkDatabase(snap.path, opts.triageDir, liveDb);
    const workCopy = path.join(opts.triageDir, "work", `work-${jobId}.db`);
    cloneFile(snap.path, workCopy);
    assertWorkDatabase(workCopy, opts.triageDir, liveDb);

    const deadline = Date.now() + opts.capMs;
    let yielded = false;
    const shouldYield = async () =>
      (await call(opts, "GET", "/api/conditions/triage/should-yield", undefined, z.object({ yield: z.boolean() }).passthrough())).yield;
    for (const [i, target] of snap.targets.entries()) {
      const rest = snap.targets.slice(i);
      if (await shouldYield()) {
        yielded = true;
        conditions.push(...rest.map((t) => outcome(t, "yielded", "a deploy was due")));
        break;
      }
      if (Date.now() > deadline) {
        conditions.push(...rest.map((t) => outcome(t, "not_reached", "the job's time cap was reached")));
        break;
      }
      progress = `condition ${i + 1} of ${snap.targets.length}`;
      try {
        conditions.push(await triageOne(opts, jobId, snap, target, workCopy));
      } catch (err) {
        if (err instanceof TriageJobFatal) {
          conditions.push(outcome(target, "failed", err.message), ...snap.targets.slice(i + 1).map((t) => outcome(t, "not_reached", "the job failed")));
          throw err;
        }
        opts.log(`${target.key}: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
        conditions.push(outcome(target, "failed", (err as Error).message));
      }
    }
    // Reviews the job does not reach are the server's to settle at completion (§4.7).
    for (const r of yielded ? [] : snap.reviews) {
      if (await shouldYield()) {
        opts.log("a deploy is due: the reviews left are not built in this job");
        yielded = true;
        break;
      }
      progress = `review of finding ${r.finding_id}`;
      await buildReview(opts, workCopy, r.finding_id, r.option_id);
    }
    await complete(opts, jobId, true, { conditions, yielded, failure: null }, null);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    opts.log(`job ${jobId} failed: ${message}`);
    await complete(opts, jobId, false, { conditions, yielded: false, failure: message.slice(0, 500) }, message.slice(0, 2000));
  } finally {
    clearInterval(beat);
  }
  return jobId;
}

function outcome(t: Target, o: ConditionOutcome["outcome"], detail: string | null): ConditionOutcome {
  return { key: t.key, episode_message_id: t.episode_message_id, outcome: o, detail: detail == null ? null : detail.slice(0, 500) };
}

async function complete(opts: WorkerOptions, jobId: number, ok: boolean, result: ConditionTriageJobResult, error: string | null): Promise<void> {
  await call(opts, "POST", `/api/jobs/${jobId}/complete`, { ok, result, error }, okSchema);
}

/** Posts a finding; `null` when the episode closed meanwhile (409). */
async function postFinding(opts: WorkerOptions, finding: ConditionFindingSubmit): Promise<number | null> {
  const checked = conditionFindingSubmitSchema.parse(finding);
  try {
    return (await call(opts, "POST", "/api/conditions/findings", checked, findingPostSchema)).id;
  } catch (err) {
    if (err instanceof HttpRefusal && err.status === 409) return null;
    throw err;
  }
}

function complement(draft: FindingDraft, target: Target, jobId: number, snap: ConditionTriageSnapshotResponse): ConditionFindingSubmit {
  return {
    ...draft,
    condition_key: target.key,
    episode_message_id: target.episode_message_id,
    basis_message_id: target.newest_message_id,
    job_id: jobId,
    snapshot_at: snap.taken_at,
    answers_seen: [],
  };
}

async function triageOne(opts: WorkerOptions, jobId: number, snap: ConditionTriageSnapshotResponse, target: Target, workCopy: string): Promise<ConditionOutcome> {
  const family = triageFamilyOf(target.key);
  if (family == null) return outcome(target, "skipped", "not a family the triage investigates");
  if (target.disclosure === "real") return outcome(target, "skipped", "investigating the real rows is not built yet; only synthetic reproductions are sent");

  const investigated = investigateSchema.parse(await runChild(opts, workCopy, { mode: "investigate", key: target.key, window_days: WINDOW_DAYS }));
  if (investigated.draft != null) {
    const id = await postFinding(opts, complement(investigated.draft, target, jobId, snap));
    if (id == null) return outcome(target, "skipped", "the episode closed before the finding was posted");
    // A rules fix with one proved option and nothing to answer gets its review at once (§4.7).
    const only = investigated.draft.options.length === 1 ? investigated.draft.options[0] : undefined;
    if (only?.proof != null && investigated.draft.questions.length === 0) {
      // The finding stands without it: a refused review is logged, and the user can ask for it again.
      await putReview(opts, id, dataReview(only.id, only.proof, null)).catch((err: unknown) => opts.log(`finding ${id}: review not stored (${String(err)})`));
    }
    return outcome(target, "finding", `rules: ${investigated.explanation_class}`);
  }
  if (family !== "broker-holding:") return outcome(target, "skipped", `no coded rule explains it and ${family} has no synthesizer yet`);

  // The reproduction: three seeds on the slice, then one on the widened slice.
  const attempts: { slice: ConditionSlice; seed: number; widened: boolean }[] = SEEDS.map((seed) => ({ slice: investigated.slice, seed, widened: false }));
  let last: { seed: number; widened: boolean; result: z.output<typeof reproduceSchema> } | null = null;
  let reproduced: { seed: number; widened: boolean; file: string; real: ConditionSlice; result: z.output<typeof reproduceSchema> } | null = null;
  for (let n = 0; n <= attempts.length; n++) {
    if (n === attempts.length) {
      if (attempts.some((a) => a.widened)) break;
      const widened = investigateSchema.parse(await runChild(opts, workCopy, { mode: "investigate", key: target.key, window_days: WIDENED_DAYS }));
      attempts.push({ slice: widened.slice, seed: SEEDS.length + 1, widened: true });
    }
    const attempt = attempts[n];
    if (attempt == null) break;
    const file = path.join(opts.triageDir, "work", `repro-${jobId}${String(n + 1).padStart(2, "0")}.db`);
    cloneFile(opts.reproBase, file);
    const result = reproduceSchema.parse(await runChild(opts, file, { mode: "reproduce", real: attempt.slice, seed: attempt.seed, base: opts.reproBase }));
    last = { seed: attempt.seed, widened: attempt.widened, result };
    if (result.leaks.length > 0) opts.log(`${target.key}: seed ${attempt.seed} leaked (${result.leaks.length}); trying another`);
    if (result.verification.reproduced && result.leaks.length === 0 && result.bundle != null) {
      reproduced = { seed: attempt.seed, widened: attempt.widened, file, real: attempt.slice, result };
      break;
    }
    fs.rmSync(file, { force: true });
  }

  if (reproduced == null) {
    if (last == null) throw new Error("no reproduction was attempted");
    const reproduction: TriageReproduction = {
      seed: last.seed,
      real_signature: last.result.verification.real_signature,
      synthetic_signature: last.result.verification.synthetic_signature,
      differs_in: last.result.leaks.length > 0 ? ["leak check"] : last.result.verification.differs_in,
      widened: last.widened,
    };
    const newest = investigated.slice.reads.at(-1);
    const id = await postFinding(
      opts,
      complement(
        {
          verdict: "unknown",
          confidence: "low",
          summary: "The condition could not be reproduced on synthetic data, so nothing was sent to the model.",
          evidence: newest == null ? [] : [{ kind: "read", ref: `${readTableOf(investigated.slice)}:${newest.id}`, note: "The read the condition stands on." }],
          options: [],
          questions: [],
          missing_evidence: "Deciding it needs the real rows, or a coded rule for this case.",
          expect_by: null,
          disclosure: "none",
          reproduced: false,
          reproduction,
          model: "rules",
        },
        target,
        jobId,
        snap
      )
    );
    return id == null ? outcome(target, "skipped", "the episode closed before the finding was posted") : outcome(target, "finding", "could not reproduce");
  }

  if (!opts.send) return outcome(target, "skipped", `shadow: reproduced (seed ${reproduced.seed}), would have been sent`);
  const bundle = reproduced.result.bundle;
  if (bundle == null) throw new Error("a reproduction without its bundle");
  const reproduction: TriageReproduction = {
    seed: reproduced.seed,
    real_signature: reproduced.result.verification.real_signature,
    synthetic_signature: reproduced.result.verification.synthetic_signature,
    differs_in: [],
    widened: reproduced.widened,
  };

  let refusedBefore: string | null = null;
  for (let tries = 0; tries < 2; tries++) {
    const callDir = prepareCall(opts, jobId, reproduced.file, bundle, refusedBefore);
    const answer = await opts.runModel(callDir);
    if ("fatal" in answer) throw new TriageJobFatal(answer.fatal);
    if ("failure" in answer) return outcome(target, "no_answer", answer.failure);
    const mapped = mapSchema.parse(
      await runChild(opts, workCopy, { mode: "map", answer: answer.structured, real: reproduced.real, reproduction, model: opts.model })
    );
    if (mapped.draft != null) {
      // A finding the contract refuses (a data fix with no option, an unknown with nothing to ask) is a refused answer.
      const checked = conditionFindingSubmitSchema.safeParse(complement(mapped.draft, target, jobId, snap));
      if (checked.success) {
        const id = await postFinding(opts, checked.data);
        return id == null ? outcome(target, "skipped", "the episode closed before the finding was posted") : outcome(target, "finding", `model: ${mapped.draft.verdict}`);
      }
      refusedBefore = checked.error.issues[0]?.message ?? "the finding does not fit its contract";
      opts.log(`${target.key}: answer refused (${refusedBefore})`);
      continue;
    }
    refusedBefore = mapped.refused;
    opts.log(`${target.key}: answer refused (${mapped.refused ?? "?"})`);
  }
  return outcome(target, "no_answer", `the answer was refused twice: ${refusedBefore ?? ""}`);
}

function readTableOf(slice: ConditionSlice): string {
  return slice.family === "broker-holding:" ? "broker_holding_reads" : "broker_balance_reads";
}

/** A call folder: the reproduction (read-only), the prompt with its bundle, the answer schema, the deny list. */
function prepareCall(opts: WorkerOptions, jobId: number, reproFile: string, bundle: TriageBundle, refused: string | null): string {
  const dir = path.join(opts.handoffDir, String(jobId), path.basename(reproFile, ".db"));
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  // The triage user writes its answer here (the handoff folder's group, §1.7).
  fs.chmodSync(dir, 0o2770);
  const repro = path.join(dir, path.basename(reproFile));
  fs.copyFileSync(reproFile, repro);
  fs.chmodSync(repro, 0o444);
  const template = fs.readFileSync(path.join(here, "prompts", "broker.md"), "utf8");
  let prompt = template
    .replace("{{JUDGE}}", bundle.condition.judge)
    .replace("{{DATABASE}}", path.basename(reproFile))
    .replace("{{BUNDLE}}", JSON.stringify(bundle, null, 2));
  if (refused != null) prompt += `\n\nYour previous answer was refused: ${refused}. Answer again within the rules above.\n`;
  fs.writeFileSync(path.join(dir, "prompt.md"), prompt);
  fs.writeFileSync(path.join(dir, "schema.json"), JSON.stringify(modelAnswerJsonSchema()));
  fs.writeFileSync(path.join(dir, "deny.json"), JSON.stringify(opts.denyPaths));
  return dir;
}

let answerJsonSchema: unknown = null;
function modelAnswerJsonSchema(): unknown {
  if (answerJsonSchema == null) throw new Error("condition triage: the answer schema was not loaded (loadAnswerSchema)");
  return answerJsonSchema;
}

/** Loads the answer's JSON Schema (the model's module is free of the database). */
export async function loadAnswerSchema(): Promise<void> {
  const { modelFindingSchema } = await import("../../src/conditionTriage/investigate/modelAnswer.js");
  answerJsonSchema = z.toJSONSchema(modelFindingSchema);
}

// ---------------------------------------------------------------- reviews (§4.7)

function dataReview(optionId: TriageOption["id"], judge: ConditionFixReviewSubmit["judge"], error: string | null): ConditionFixReviewSubmit {
  return {
    option_id: optionId,
    kind: "data",
    status: error == null && judge != null ? "ready" : "failed",
    branch: null,
    explanation: null,
    predicted: [],
    measured: [],
    judge,
    captures: [],
    diff_text: null,
    error: error == null && judge == null ? "the option could not be proved" : error,
  };
}

async function putReview(opts: WorkerOptions, findingId: number, review: ConditionFixReviewSubmit): Promise<void> {
  await call(opts, "PUT", `/api/conditions/findings/${findingId}/review`, review, okSchema);
}

/** A requested data-fix review: the option proved on the work copy; a failure is a failed review, not a failed job. */
async function buildReview(opts: WorkerOptions, workCopy: string, findingId: number, optionId: TriageOption["id"]): Promise<void> {
  let review: ConditionFixReviewSubmit;
  try {
    const r = reviewSchema.parse(await runChild(opts, workCopy, { mode: "review", finding_id: findingId, option_id: optionId }));
    review = dataReview(optionId, r.judge, r.error);
  } catch (err) {
    review = dataReview(optionId, null, (err as Error).message.slice(0, 2000));
  }
  // A finding deleted meanwhile refuses its review; the other reviews still go.
  await putReview(opts, findingId, review).catch((err: unknown) => opts.log(`finding ${findingId}: review not stored (${String(err)})`));
}
