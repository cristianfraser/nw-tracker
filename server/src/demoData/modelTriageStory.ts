/**
 * The demo's model finding (docs/demo-triage-plan.md, S3): the morning after the bank first states a
 * balance without the debit it reversed (`bankBalanceStory.ts`), the pick stores the finding the
 * model gave on that state, and the call's shadow record — what the model was shown — sits beside
 * it for the demo to serve.
 *
 * The model is not called at build time. Its answer was recorded once through the real worker
 * (`triage/bank-balance-s3/`, see its `how`) and is replayed here through the real map back
 * (`mapFinding`) onto the slice as the pick sees it. The answer speaks only in the bundle's
 * references; each one it uses is bound to a role the story guarantees on every build day (the
 * account, the dropped debit, the slice's latest movement, the first read on or after the debit's
 * day, the last read that agrees, the night's read), so the text stays true whatever day the demo
 * is built. A reference with no role, or a slice that is not the story's shape, throws.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { parseJsonWith } from "nw-tracker-contracts/formats/json";
import { cutSlice } from "../conditionTriage/families/index.js";
import type { FindingDraft } from "../conditionTriage/investigate/rulesDraft.js";
import { mapFinding } from "../conditionTriage/investigate/mapBack.js";
import { modelFindingSchema, type ModelFinding } from "../conditionTriage/investigate/modelAnswer.js";
import type { ConditionSlice } from "../conditionTriage/investigate/slice.js";
import { SHADOW_FILES, shadowFolder, shadowOutcomeSchema, type ShadowOutcome } from "../conditionTriage/shadowBundles.js";
import type { BankBalanceStory } from "./bankBalanceStory.js";

/** The worker's own window (`WINDOW_DAYS`, scripts/conditionTriage/worker.ts). */
const WINDOW_DAYS = 30;

const ROLES = ["account", "dropped", "latest_movement", "dropped_read", "last_ok", "night_read"] as const;
type Role = (typeof ROLES)[number];

const fixtureSchema = z
  .object({
    recorded_on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    model: z.string().min(1),
    how: z.string().min(1),
    /** The recorded reference of each role the answer uses. */
    roles: z.record(z.string().regex(/^[AMR]\d+$/), z.enum(ROLES)),
    answer: modelFindingSchema,
  })
  .strict();
export type ModelStoryFixture = z.infer<typeof fixtureSchema>;

export const S3_FIXTURE_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "triage", "bank-balance-s3");

export function loadS3Fixture(): ModelStoryFixture {
  return parseJsonWith(fixtureSchema, fs.readFileSync(path.join(S3_FIXTURE_DIR, "answer.json"), "utf8"), "demo S3 fixture");
}

export function loadS3ShadowOutcome(): ShadowOutcome {
  return parseJsonWith(shadowOutcomeSchema, fs.readFileSync(path.join(S3_FIXTURE_DIR, "shadow", "outcome.json"), "utf8"), "demo S3 shadow outcome");
}

function refAt(prefix: "A" | "M" | "R", index: number, role: Role): string {
  if (index < 0) throw new Error(`demo S3: the slice has no ${role}`);
  return `${prefix}${index + 1}`;
}

/** Each role's reference on `slice`, which must be the story's first morning: one read that differs, the newest. */
export function storyRoleRefs(slice: ConditionSlice, story: BankBalanceStory): Record<Role, string> {
  if (slice.family !== "bank-balance:") throw new Error(`demo S3: a ${slice.family} slice`);
  const reads = slice.reads;
  const night = reads.at(-1);
  if (night == null || night.status !== "mismatch" || night.streak !== 1 || night.day !== story.night) {
    throw new Error(`demo S3: the newest read is not the story's first that differs (${night?.day} ${night?.status}/${night?.streak})`);
  }
  if (reads.slice(0, -1).some((r) => r.status !== "ok")) throw new Error("demo S3: a read before the night does not agree");
  const latest = slice.movements.at(-1);
  if (latest == null || latest.occurred_on >= story.night) throw new Error(`demo S3: a movement is booked on or after the night ${story.night}`);
  return {
    account: refAt("A", slice.accounts.findIndex((a) => a.id === story.account_id), "account"),
    dropped: refAt("M", slice.movements.findIndex((m) => m.id === story.dropped.movement_id), "dropped"),
    latest_movement: refAt("M", slice.movements.length - 1, "latest_movement"),
    dropped_read: refAt("R", reads.findIndex((r) => r.day >= story.dropped.occurred_on), "dropped_read"),
    last_ok: refAt("R", reads.length - 2, "last_ok"),
    night_read: refAt("R", reads.length - 1, "night_read"),
  };
}

/** The recorded answer with each reference moved to its role's reference on the current slice. */
export function rebindAnswer(fixture: ModelStoryFixture, current: Record<Role, string>): ModelFinding {
  const move = (ref: string): string => {
    if (ref === "diff") return ref;
    const role = fixture.roles[ref];
    if (role == null) throw new Error(`demo S3: the recorded answer uses {${ref}}, which has no role`);
    return current[role];
  };
  const text = (t: string) => t.replace(/\{([^{}]*)\}/g, (_m, ref: string) => `{${move(ref.trim())}}`);
  const a = fixture.answer;
  return modelFindingSchema.parse({
    ...a,
    summary: text(a.summary),
    evidence: a.evidence.map((e) => ({ ...e, ref: /^[AMR]\d+$|^diff$/.test(e.ref) ? move(e.ref) : e.ref, note: text(e.note) })),
    options: a.options.map((o) => ({ ...o, label: text(o.label), why: text(o.why) })),
    questions: a.questions.map((q) => ({ ...q, text: text(q.text), choices: q.choices.map(text) })),
    missing_evidence: a.missing_evidence == null ? null : text(a.missing_evidence),
  });
}

/** The recorded answer as the finding about the condition as it stands, the reproduction as the recorded call had it. */
export function s3FindingDraft(key: string, story: BankBalanceStory): FindingDraft {
  const fixture = loadS3Fixture();
  const outcome = loadS3ShadowOutcome();
  const real = cutSlice(key, WINDOW_DAYS);
  const synthetic = outcome.synthetic_signature;
  const recorded = outcome.real_signature;
  if (synthetic == null || typeof synthetic !== "object" || recorded == null || typeof recorded !== "object") {
    throw new Error("demo S3: the shadow outcome has no signatures");
  }
  return mapFinding(rebindAnswer(fixture, storyRoleRefs(real, story)), {
    real,
    fintual: null,
    reproduction: {
      seed: outcome.seed,
      real_signature: recorded as Record<string, unknown>,
      synthetic_signature: synthetic as Record<string, unknown>,
      differs_in: [],
      widened: outcome.widened,
    },
    model: fixture.model,
  });
}

/** Writes the recorded call's shadow record under the demo's triage folder, as the job `jobId` kept it at `at`. */
export function writeS3ShadowRecord(triageDir: string, jobId: number, key: string, at: Date): void {
  const outcome = loadS3ShadowOutcome();
  const dir = shadowFolder(triageDir, jobId, outcome.name);
  fs.mkdirSync(dir, { recursive: true });
  for (const f of SHADOW_FILES) {
    if (f === "outcome.json") continue;
    fs.copyFileSync(path.join(S3_FIXTURE_DIR, "shadow", f), path.join(dir, f));
  }
  // Written last, as the worker does: a folder without its outcome is still being written.
  const rewritten: ShadowOutcome = { ...outcome, key, job_id: jobId, written_at: at.toISOString() };
  fs.writeFileSync(path.join(dir, "outcome.json"), `${JSON.stringify(rewritten, null, 2)}\n`);
}
