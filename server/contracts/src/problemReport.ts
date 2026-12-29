import { z } from "zod";
import { ingestStepFailureClassSchema, INGEST_RUN_KINDS } from "./runs.js";

/**
 * What the server's database says for the problem report (`npm run report`), as
 * `server/scripts/problem-report-db.ts` prints it for `ingest/src/report/`. Everything is a count, an
 * instant or a word of a list in the code; a word the script's lists lack is null, counted and not
 * named. The exceptions are in the fields whose name starts with `raw_`: the report reduces those
 * itself, against the published source, and must never print them.
 */

/** What the script prints before its JSON line. */
export const PROBLEM_REPORT_RESULT_PREFIX = "problem-report: result ";

/** One part of the report, or the error that kept it from being read: its class and code, never its message. */
const part = <T extends z.ZodType>(value: T) =>
  z.union([z.object({ value }).strict(), z.object({ failed: z.object({ error_class: z.string(), code: z.string().nullable() }).strict() }).strict()]);

const count = z.number().int().nonnegative();
const word = z.string().nullable();

const lastStepSchema = z
  .object({
    raw_label: z.string(),
    run_kind: z.enum(INGEST_RUN_KINDS).nullable(),
    at: z.string(),
    ok: z.boolean(),
    timed_out: z.boolean(),
    failure_class: ingestStepFailureClassSchema.nullable(),
    /** What a failed step said, as errors' messages; empty for one that passed. */
    raw_problems: z.array(z.string()),
  })
  .strict();
export type ProblemReportStep = z.infer<typeof lastStepSchema>;

const storedErrorSchema = z
  .object({ raw_site: z.string(), raw_class: z.string(), raw_message: z.string(), raw_stack: z.string().nullable(), count, last_seen: z.string() })
  .strict();
export type ProblemReportStoredError = z.infer<typeof storedErrorSchema>;

export const problemReportDatabaseSchema = z
  .object({
    /** A write-ahead file with no server reading it: what it holds is not in the figures. */
    unread_writes: z.boolean(),
    migrations: part(z.object({ applied: count, newest: word, pending: z.array(z.string()), unlisted: count }).strict()),
    integrity_problems: part(count),
    foreign_key_problems: part(z.array(z.object({ raw_table: z.string(), rows: count }).strict())),
    runs: part(z.array(z.object({ kind: word, status: word, count }).strict())),
    jobs: part(z.array(z.object({ kind: word, status: word, count }).strict())),
    /** Each step's last recorded run, by its label. */
    last_steps: part(z.array(lastStepSchema)),
    conditions: part(z.array(z.object({ prefix: word, count }).strict())),
    documents: part(z.array(z.object({ kind: word, count }).strict())),
    errors: part(z.array(storedErrorSchema)),
  })
  .strict();
export type ProblemReportDatabase = z.infer<typeof problemReportDatabaseSchema>;
export type ProblemReportPart<T> = { value: T } | { failed: { error_class: string; code: string | null } };
