/**
 * What the shadow period would have sent (docs/card-triage-plan.md §1): with `CONDITION_TRIAGE_SEND`
 * off, the worker keeps each verified reproduction's call folder — the prompt, the answer schema and
 * the deny list exactly as a send would write them, the bundle alone and the outcome — in
 * `<triage dir>/shadow/<job id>/<name>/`, for the owner to read before sending is switched on. The
 * server lists and serves them (`GET /api/conditions/triage/shadow…`) and prunes them after
 * `REVIEW_KEEP_DAYS`. Reads the file system only (the worker imports it; it never opens a database).
 */
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { parseJsonWith } from "nw-tracker-contracts/formats/json";
import { InputError } from "../inputError.js";
import { conditionTriageDir } from "./triageDir.js";

/** Kept as long as a fix review (`reviews.ts`). */
export const SHADOW_KEEP_DAYS = 14;

/** The files a shadow record holds, and the only ones served. */
export const SHADOW_FILES = ["prompt.md", "schema.json", "deny.json", "bundle.json", "outcome.json"] as const;
export type ShadowFile = (typeof SHADOW_FILES)[number];

export const shadowOutcomeSchema = z
  .object({
    key: z.string().min(1),
    family: z.string().min(1),
    job_id: z.number().int().positive(),
    name: z.string().min(1),
    written_at: z.string().min(1),
    seed: z.number().int(),
    widened: z.boolean(),
    /** The leak check of the prompt against the real slice's terms: empty, or the record is not kept. */
    privacy_hits: z.array(z.string()),
    /** The reproduction the SQL tool would have opened (the file itself is not kept); null for a broker mail's template fix, prepared on the mail's synthetic copy. */
    reproduction: z.object({ file: z.string().min(1), bytes: z.number().int().nonnegative(), sha256: z.string().min(1) }).strict().nullable(),
    real_signature: z.unknown(),
    synthetic_signature: z.unknown(),
  })
  .strict();
export type ShadowOutcome = z.infer<typeof shadowOutcomeSchema>;

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** The shadow folder of a triage folder. */
export function shadowRoot(triageDir: string = conditionTriageDir()): string {
  return path.join(triageDir, "shadow");
}

/** One record's folder (`<shadow>/<job>/<name>/`); the name is a reproduction's file stem. */
export function shadowFolder(triageDir: string, jobId: number, name: string): string {
  if (!NAME_RE.test(name)) throw new Error(`shadow record name ${JSON.stringify(name)} is not a plain file stem`);
  return path.join(shadowRoot(triageDir), String(jobId), name);
}

export type ShadowRecord = ShadowOutcome & { files: ShadowFile[] };

/** Every kept record, newest first. A folder without a readable outcome throws (the worker writes it last). */
export function listShadowRecords(triageDir: string = conditionTriageDir()): ShadowRecord[] {
  const root = shadowRoot(triageDir);
  if (!fs.existsSync(root)) return [];
  const out: ShadowRecord[] = [];
  for (const job of fs.readdirSync(root)) {
    if (/^\d+$/.test(job)) out.push(...shadowRecordsOfJob(Number(job), triageDir));
  }
  return out.sort((a, b) => b.written_at.localeCompare(a.written_at) || b.job_id - a.job_id);
}

/** The records one job kept (none when it kept none, or they were pruned). */
export function shadowRecordsOfJob(jobId: number, triageDir: string = conditionTriageDir()): ShadowRecord[] {
  const jobDir = path.join(shadowRoot(triageDir), String(jobId));
  if (!fs.existsSync(jobDir)) return [];
  const out: ShadowRecord[] = [];
  for (const name of fs.readdirSync(jobDir)) {
    const dir = path.join(jobDir, name);
    const outcomeFile = path.join(dir, "outcome.json");
    if (!fs.existsSync(outcomeFile)) continue; // still being written
    const outcome = parseJsonWith(shadowOutcomeSchema, fs.readFileSync(outcomeFile, "utf8"), `shadow record ${jobId}/${name}`);
    out.push({ ...outcome, files: SHADOW_FILES.filter((f) => fs.existsSync(path.join(dir, f))) });
  }
  return out;
}

/** The path of one listed file of one record, for `GET …/shadow/:job/:name/:file` (never a client path). */
export function shadowRecordFile(jobId: number, name: string, file: string, triageDir: string = conditionTriageDir()): string {
  if (!(SHADOW_FILES as readonly string[]).includes(file)) throw new InputError(`a shadow record has no file ${file}`, 404);
  if (!NAME_RE.test(name)) throw new InputError(`no shadow record ${name}`, 404);
  const dir = shadowFolder(triageDir, jobId, name);
  const target = path.join(dir, file);
  if (!fs.existsSync(path.join(dir, "outcome.json")) || !fs.existsSync(target)) throw new InputError(`job ${jobId} kept no shadow record ${name}/${file}`, 404);
  const real = fs.realpathSync(target);
  if (path.dirname(real) !== fs.realpathSync(dir) || !fs.statSync(real).isFile()) throw new InputError(`${file} is not a file of the shadow record`, 404);
  return real;
}

/** Job folders older than `SHADOW_KEEP_DAYS` (by their newest change) go whole. */
export function pruneShadowRecords(now: Date = new Date(), triageDir: string = conditionTriageDir()): number {
  const root = shadowRoot(triageDir);
  if (!fs.existsSync(root)) return 0;
  const cutoff = now.getTime() - SHADOW_KEEP_DAYS * 86_400_000;
  let gone = 0;
  for (const job of fs.readdirSync(root)) {
    const dir = path.join(root, job);
    if (fs.statSync(dir).mtimeMs >= cutoff) continue;
    fs.rmSync(dir, { recursive: true, force: true });
    gone += 1;
  }
  return gone;
}
