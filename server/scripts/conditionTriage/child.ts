/**
 * The worker's database child (docs/condition-triage-plan.md §1.3): the server code that reads a
 * database runs here, one process per database, with `NW_TRACKER_TEST_DB` naming it — the work copy
 * of the snapshot, or a synthetic reproduction `repro-<n>.db`, both in the triage's work folder.
 *
 *   tsx scripts/conditionTriage/child.ts <request.json> <response.json>
 *
 * Modes: `investigate` (the slice, its explanation and the rules' proved finding), `rules` (a
 * `rules`-tier family: its coded rules' proved finding, or null, and what a rule would need), `prove` (each
 * option written and judged, rolled back), `review` (a data-fix review's judge), `reproduce` (plant
 * the real slice's shape, verify it, check for leaks, build the bundle), `map` (the model's answer
 * checked, mapped onto the real rows and its fixes proved; a broken rule comes back as `refused`). The response is
 * `{ok: true, result}` or `{ok: false, error}`.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { parseJsonWith } from "nw-tracker-contracts/formats/json";
import { triageOptionSchema, triageReproductionSchema } from "nw-tracker-contracts/requests/conditionFindings";
import { assertWorkDatabase, unrecordedMigrations } from "./guards.js";

const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

const sliceSchema = z.custom<import("../../src/conditionTriage/investigate/slice.js").ConditionSlice>(
  (v) => typeof v === "object" && v != null && "family" in v && "key" in v,
  "a condition slice"
);

const keyAnswerSchema = z
  .object({ id: z.number().int(), finding_id: z.number().int().nullable(), question_id: z.string().nullable(), answer: z.string(), question: z.string().nullable() })
  .strict();

const childRequestSchema = z.discriminatedUnion("mode", [
  z
    .object({ mode: z.literal("investigate"), key: z.string().min(1), window_days: z.number().int().positive(), with_bundle: z.boolean().optional() })
    .strict(),
  z.object({ mode: z.literal("rules"), key: z.string().min(1), window_days: z.number().int().positive() }).strict(),
  z.object({ mode: z.literal("prove"), key: z.string().min(1), options: z.array(triageOptionSchema) }).strict(),
  z.object({ mode: z.literal("review"), finding_id: z.number().int().positive(), option_id: z.string().min(1) }).strict(),
  z
    .object({ mode: z.literal("reproduce"), real: sliceSchema, seed: z.number().int(), base: z.string().min(1), answers: z.array(keyAnswerSchema) })
    .strict(),
  z
    .object({
      mode: z.literal("map"),
      answer: z.unknown(),
      real: sliceSchema,
      reproduction: triageReproductionSchema.nullable(),
      model: z.string().min(1),
      answers: z.array(keyAnswerSchema),
    })
    .strict(),
  // The payloads a data fix moves (§4.7): built on this copy, with the option's actions written first when given.
  z.object({ mode: z.literal("payloads"), option: triageOptionSchema, apply: z.boolean() }).strict(),
  // What a code review needs of the finding: its options, disclosure and reproduction, and the real slice the privacy scan searches.
  z.object({ mode: z.literal("code_context"), finding_id: z.number().int().positive() }).strict(),
  // The real slice's values a prepared fix must not carry (§4.5), for a finding posted in this job (not in the copy yet).
  z.object({ mode: z.literal("privacy_terms"), real: sliceSchema }).strict(),
  z.object({ mode: z.literal("mail_fix_context"), key: z.string().min(1), seed: z.number().int() }).strict(),
]);
export type ChildRequest = z.infer<typeof childRequestSchema>;

async function main(): Promise<void> {
  const [requestFile, responseFile] = process.argv.slice(2);
  if (!requestFile || !responseFile) throw new Error("usage: child.ts <request.json> <response.json>");
  const dbFile = process.env.NW_TRACKER_TEST_DB;
  const triageDir = process.env.NW_CONDITION_TRIAGE_DIR;
  if (!dbFile || !path.isAbsolute(dbFile)) throw new Error("condition triage child: NW_TRACKER_TEST_DB must name the database copy (absolute)");
  if (!triageDir) throw new Error("condition triage child: NW_CONDITION_TRIAGE_DIR is required");
  const liveDb = process.env.CONDITION_TRIAGE_LIVE_DB;
  if (!liveDb || !path.isAbsolute(liveDb)) throw new Error("condition triage child: CONDITION_TRIAGE_LIVE_DB must name the live database (absolute)");
  assertWorkDatabase(dbFile, triageDir, liveDb);
  const request = parseJsonWith(childRequestSchema, fs.readFileSync(requestFile, "utf8"), "condition triage child request");
  // The work copy is read as it is: a migration it lacks would be applied by opening it.
  if (request.mode !== "reproduce") {
    const missing = unrecordedMigrations(dbFile, path.join(serverDir, "migrations"));
    if (missing.length > 0) throw new Error(`condition triage child: the work copy lacks migrations ${missing.join(", ")}`);
  }
  let out: { ok: true; result: unknown } | { ok: false; error: string };
  try {
    out = { ok: true, result: await run(request, dbFile) };
  } catch (err) {
    out = { ok: false, error: err instanceof Error ? (err.stack ?? err.message) : String(err) };
  }
  fs.writeFileSync(responseFile, JSON.stringify(out));
}

async function run(request: ChildRequest, dbFile: string): Promise<unknown> {
  // Imported only now: opening the database happens on import.
  const { db } = await import("../../src/db.js");
  const { accountOrNull, fintualClpBalanceAccountId, fintualUsdAccountId } = await import("../../src/brokerAdapter.js");
  const { proveOption } = await import("../../src/conditionTriage/apply.js");
  const { cutSlice } = await import("../../src/conditionTriage/families/index.js");
  const { explainSlice } = await import("../../src/conditionTriage/investigate/explain.js");
  const { proveOptions, rulesTriage } = await import("../../src/conditionTriage/investigate/rulesTriage.js");
  const prove = proveOptions;
  const rulesOf = (key: string, windowDays: number) => rulesTriage(key, windowDays, new Date());

  switch (request.mode) {
    case "rules": {
      const { draft, answers_seen, missing_evidence } = rulesOf(request.key, request.window_days);
      return { draft, answers_seen, missing_evidence };
    }
    case "investigate": {
      const slice = cutSlice(request.key, request.window_days);
      const explanation = explainSlice(slice);
      const { draft, answers_seen, answers } = rulesOf(request.key, request.window_days);
      let bundle: unknown = null;
      if (request.with_bundle === true) {
        const { buildTriageBundle } = await import("../../src/conditionTriage/investigate/bundle.js");
        const { verdictSignature } = await import("../../src/conditionTriage/investigate/signature.js");
        bundle = buildTriageBundle(slice, explanation, verdictSignature(slice, explanation), "none");
      }
      return { slice, explanation_class: explanation.class, draft, answers_seen, answers, bundle };
    }
    case "prove":
      return prove(request.key, request.options);
    case "review": {
      const { findingById } = await import("../../src/conditionTriage/findings.js");
      const finding = findingById(request.finding_id);
      const option = finding.options.find((o) => o.id === request.option_id);
      if (option == null) throw new Error(`finding ${request.finding_id} has no option ${request.option_id}`);
      const key = finding.condition_key;
      if (finding.verdict === "code_bug") return { condition_key: key, verdict: finding.verdict, option, judge: null, error: null };
      if (option.actions.length === 0) return { condition_key: key, verdict: finding.verdict, option, judge: null, error: `option ${request.option_id} writes nothing to review` };
      const r = proveOption(key, option);
      return { condition_key: key, verdict: finding.verdict, option, judge: r.proof, error: r.refusal == null ? null : r.refusal.message };
    }
    case "map": {
      const { modelFindingSchema } = await import("../../src/conditionTriage/investigate/modelAnswer.js");
      const { mapFinding, ModelAnswerRefused } = await import("../../src/conditionTriage/investigate/mapBack.js");
      const parsed = modelFindingSchema.safeParse(request.answer);
      if (!parsed.success) return { draft: null, refused: `the answer does not fit the schema: ${parsed.error.issues[0]?.message ?? "invalid"}` };
      const wallet = accountOrNull(fintualUsdAccountId);
      try {
        const { withoutAnswered } = await import("../../src/conditionTriage/investigate/answers.js");
        const draft = mapFinding(parsed.data, {
          real: request.real,
          fintual: wallet == null ? null : { broker: "fintual", wallet, pesoBalance: accountOrNull(fintualClpBalanceAccountId) },
          reproduction: request.reproduction,
          model: request.model,
        });
        const proved = prove(request.real.key, draft.options);
        // A question the user already answered is not asked again (§3.6).
        return { draft: { ...draft, options: proved.options, questions: withoutAnswered(draft.questions, request.answers) }, refused: null };
      } catch (err) {
        if (err instanceof ModelAnswerRefused) return { draft: null, refused: err.message };
        throw err;
      }
    }
    case "reproduce": {
      const { synthesizeSlice } = await import("../../src/conditionTriage/families/index.js");
      const { verifyReproduction } = await import("../../src/conditionTriage/investigate/synthesize.js");
      const { fileHolds, fileLeaks, plantedLeaks } = await import("../../src/conditionTriage/investigate/leakCheck.js");
      const { buildTriageBundle } = await import("../../src/conditionTriage/investigate/bundle.js");
      const { verdictSignature } = await import("../../src/conditionTriage/investigate/signature.js");
      const { scrubAnswers } = await import("../../src/conditionTriage/investigate/answers.js");
      const synthesis = synthesizeSlice(request.real, request.seed);
      const verified = verifyReproduction(request.real, synthesis, cutSlice);
      const { synthetic, ...verification } = verified;
      if (!verified.reproduced || synthetic == null) return { verification, leaks: [], bundle: null, answers: [] };
      db.pragma("wal_checkpoint(TRUNCATE)");
      const leaks = [...plantedLeaks(request.real, synthetic, fileHolds(request.base)), ...fileLeaks(request.real, dbFile, request.base)];
      const explanation = explainSlice(synthetic);
      const bundle = leaks.length > 0 ? null : buildTriageBundle(synthetic, explanation, verdictSignature(synthetic, explanation), path.basename(dbFile));
      return { verification, leaks, bundle, answers: scrubAnswers(request.answers, request.real, synthesis.shift_days) };
    }
    case "payloads": {
      const { buildMeasuredPayloads } = await import("../../src/conditionTriage/measure.js");
      return { payloads: await buildMeasuredPayloads(request.option, request.apply) };
    }
    case "privacy_terms": {
      const { privacyTerms } = await import("../../src/conditionTriage/investigate/leakCheck.js");
      return privacyTerms(request.real);
    }
    case "mail_fix_context": {
      const { brokerMailFixContext } = await import("../../src/conditionTriage/families/brokerMail.js");
      return brokerMailFixContext(request.key, request.seed);
    }
    case "code_context": {
      const { findingById } = await import("../../src/conditionTriage/findings.js");
      const finding = findingById(request.finding_id);
      const window = finding.reproduction?.widened === true ? 90 : 30;
      const { privacyTerms } = await import("../../src/conditionTriage/investigate/leakCheck.js");
      const slice = cutSlice(finding.condition_key, window);
      return { finding, slice, privacy_terms: privacyTerms(slice) };
    }
  }
}

await main();
