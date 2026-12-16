/**
 * The shape of the model's answer (docs/condition-triage-plan.md §3.1), the `--json-schema` the CLI
 * is held to. Free of the database (the worker's orchestrator reads it); `mapBack.ts` turns an
 * answer into a finding about the real rows.
 */
import { z } from "zod";
import { TRIAGE_CONFIDENCES, TRIAGE_OPTION_IDS, TRIAGE_VERDICTS } from "nw-tracker-contracts/requests/conditionFindings";

/** A bundle reference: A1… accounts, M1… movements, R1… reads, L1… list problems, or the difference. */
export const MODEL_REF = /^(A|M|R|L)[1-9]\d{0,2}$|^diff$/;

export const modelFindingSchema = z
  .object({
    verdict: z.enum(TRIAGE_VERDICTS),
    confidence: z.enum(TRIAGE_CONFIDENCES),
    summary: z.string().min(1).max(600),
    evidence: z
      .array(
        z
          .object({
            kind: z.enum(["row", "read", "file", "hypothesis"]),
            /** A bundle reference (A1, M2, R3, L1, diff), a repository file path for `file`, empty for a hypothesis. */
            ref: z.string().max(200),
            note: z.string().max(250),
          })
          .strict()
      )
      .max(20),
    options: z
      .array(
        z
          .object({
            id: z.enum(TRIAGE_OPTION_IDS),
            label: z.string().min(1).max(100),
            why: z.string().max(350),
            /** For a data_fix: the list problem (L<n>) whose listed movement booking it fixes, else null. */
            book_listed: z.string().regex(/^L[1-9]\d{0,2}$/).nullable(),
            code_pointers: z
              .array(z.object({ file: z.string().min(1).max(300), line: z.number().int().positive().nullable(), change: z.string().max(400) }).strict())
              .max(5),
          })
          .strict()
      )
      .max(3),
    questions: z
      .array(
        z
          .object({
            id: z.enum(["q1", "q2", "q3"]),
            text: z.string().min(1).max(250),
            choices: z.array(z.string().min(1).max(60)).max(4),
            blocks: z.boolean(),
          })
          .strict()
      )
      .max(3),
    missing_evidence: z.string().max(350).nullable(),
    /** For a transient finding: days after the newest read by which the broker should agree. */
    expect_by_days: z.number().int().min(1).max(60).nullable(),
  })
  .strict();
export type ModelFinding = z.infer<typeof modelFindingSchema>;

