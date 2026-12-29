import { z } from "zod";
import { yearMonthSchema } from "./formats/schemas.js";
import { rutVerifierHolds } from "./formats/identifiers.js";
import { CL_PAYSLIP_LINE_KINDS } from "./payslipLineKinds.js";

/**
 * A Chilean payslip handed in from the app (the income page), of any employer. The ingest service reads the PDF; one
 * that is whole and understood is booked at once, any other comes back as a draft with what does not hold, which the
 * person corrects. A payslip with no PDF is typed in the same form.
 *
 *   browser → server  POST  /api/income/payslips/upload    multipart `file`, `password`?
 *                     POST  /api/income/payslips           the form (`payslipConfirmSchema`)
 *                     GET   /api/income/payslips/waiting   the drafts not answered yet
 *                     POST  /api/income/payslips/discard   { id }
 *   server → feeder   the same four under <feeder>/payslips
 */
export const PAYSLIPS_FEEDER_PATH = "/payslips";

const pesos = z.number().int();
const name = z.string().regex(/^[a-z]+$/);

export const payslipFormLineSchema = z
  .object({
    side: z.enum(["haber", "descuento"]),
    section: z.enum(["imponible", "no_imponible", "legal", "other"]).nullable(),
    label: z.string().trim().min(1).max(200),
    amount: pesos,
    kind: z.enum(CL_PAYSLIP_LINE_KINDS),
  })
  .strict();
export type PayslipFormLine = z.infer<typeof payslipFormLineSchema>;

/** A payslip as a person states it: whole, or refused by the sums. */
export const payslipFormSchema = z
  .object({
    period_month: yearMonthSchema,
    employer_name: z.string().trim().min(1).max(200),
    employer_rut: z.string().refine(rutVerifierHolds, "not a RUT whose verifier digit holds").nullable(),
    kind: z.enum(["salary", "severance"]),
    pension_fund: name.nullable(),
    health_provider: name.nullable(),
    /** What the pension is a tenth of; null: the taxable earnings' sum. */
    taxable_base: pesos.nonnegative().nullable(),
    /** The totals the payslip prints; null: it prints none. */
    total_earnings: pesos.nullable(),
    total_deductions: pesos.nullable(),
    net_pay: pesos,
    lines: z.array(payslipFormLineSchema).min(1).max(100),
  })
  .strict();
export type PayslipForm = z.infer<typeof payslipFormSchema>;

export const PAYSLIP_PROBLEMS = [
  /** A scan: the form starts empty. */
  "no_text",
  "no_lines",
  /** The lines do not add up to a printed figure; `items` names each. */
  "sums",
  /** Two readings of the page add up: which one is right cannot be told. */
  "ambiguous",
  /** Something printed among the amounts was not understood; `items` quotes it. */
  "unread_amount",
  "mixed_numbers",
  "no_net",
  "several_nets",
  /** The PDF holds more than one payslip: the form has the first. */
  "several_payslips",
  /** The payslip prints one figure alone to hold its lines to. */
  "few_totals",
  "no_period",
  "no_employer",
  "no_pension_fund",
  /** Lines nobody has said what they are; `items` gives their labels. */
  "unknown_lines",
  "taxable_base",
  /** An amount unlike what the law gives for this pay (two amounts exchanged look like this); `items` names the lines. */
  "odd_amounts",
  /** The income tax is not the one the month's table gives for this pay (the server's check). */
  "income_tax",
  /** Nothing says the payslip is this person's. */
  "whose",
  /** It prints another person's RUT: it cannot be booked. */
  "another_person",
  /** The month has another payslip of this employer; see `same_month`. */
  "same_month",
  /** The server did not take it; `items` gives its reason. */
  "refused",
] as const;
export type PayslipProblemCode = (typeof PAYSLIP_PROBLEMS)[number];

const problemSchema = z.object({ code: z.enum(PAYSLIP_PROBLEMS), items: z.array(z.string()) }).strict();
export type PayslipProblem = z.infer<typeof problemSchema>;

/** The payslip on file for the month and employer of a draft. */
const sameMonthSchema = z.object({ document: z.string(), net_pay: pesos, replaceable: z.boolean() }).strict();

/** The form as far as it was read, and what keeps it from being booked. */
export const payslipDraftSchema = z
  .object({
    /** Null: a payslip typed by hand, not kept anywhere yet. */
    id: z.string().nullable(),
    /** Whether the person can drop it: a file of theirs that waits, not one a source filed. */
    discardable: z.boolean(),
    form: payslipFormSchema
      .extend({
        period_month: yearMonthSchema.nullable(),
        employer_name: z.string().nullable(),
        employer_rut: z.string().nullable(),
        net_pay: pesos.nullable(),
        lines: z.array(payslipFormLineSchema.extend({ kind: payslipFormLineSchema.shape.kind.nullable() })),
      })
      .strict(),
    /** Amounts printed and not taken as lines: the employer's own contributions, taxable bases, days. */
    not_counted: z.array(z.object({ label: z.string(), amount: pesos, why: z.enum(["employer", "information"]) }).strict()),
    /** None: it was read whole since, and waits for the next import or the person's word. */
    problems: z.array(problemSchema),
    same_month: sameMonthSchema.nullable(),
  })
  .strict();
export type PayslipDraft = z.infer<typeof payslipDraftSchema>;

export const payslipUploadRequestSchema = z.object({ content_base64: z.string().min(1), password: z.string().max(200).optional() }).strict();
export type PayslipUploadRequest = z.infer<typeof payslipUploadRequestSchema>;

export const payslipConfirmSchema = z
  .object({
    /** The draft it answers; null: typed by hand. */
    id: z.string().max(300).nullable(),
    form: payslipFormSchema,
    /** For a month that already has a payslip of this employer. */
    same_month: z.enum(["replace", "add"]).optional(),
  })
  .strict();
export type PayslipConfirm = z.infer<typeof payslipConfirmSchema>;

export const payslipDiscardSchema = z.object({ id: z.string().min(1).max(300) }).strict();

const booked = { period_month: yearMonthSchema, employer_name: z.string(), net_pay: pesos };

export const payslipUploadAnswerSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("booked"), ...booked, /** The deposit it was tied to. */ movement_id: z.number().int().nullable() }).strict(),
  z.object({ status: z.literal("duplicate"), ...booked }).strict(),
  z.object({ status: z.literal("review"), draft: payslipDraftSchema }).strict(),
  /** `wrong`: one was given, and it does not open the file. Nothing is kept. */
  z.object({ status: z.literal("password"), wrong: z.boolean() }).strict(),
]);
export type PayslipUploadAnswer = z.infer<typeof payslipUploadAnswerSchema>;

export const payslipsWaitingAnswerSchema = z.object({ drafts: z.array(payslipDraftSchema) }).strict();
export type PayslipsWaitingAnswer = z.infer<typeof payslipsWaitingAnswerSchema>;

export const PAYSLIP_REFUSALS = ["not_a_pdf", "not_a_payslip", "another_person", "draft_gone"] as const;
/** Answered as a 400, nothing kept. */
export const payslipRefusalSchema = z.object({ error: z.enum(PAYSLIP_REFUSALS), message: z.string() }).strict();
export type PayslipRefusal = z.infer<typeof payslipRefusalSchema>;

// -- What the server adds for the page -----------------------------------------------------------------

/** The one bank deposit of exactly the net pay around the payday: evidence for the person, never a condition. */
export type PayslipDeposit = { movement_id: number; received_on: string; amount: number };
export type PayslipPageDraft = PayslipDraft & { deposit: PayslipDeposit | null };
export type PayslipPageAnswer = Exclude<PayslipUploadAnswer, { status: "review" }> | { status: "review"; draft: PayslipPageDraft };
export type PayslipsWaitingResponse = { drafts: PayslipPageDraft[] };
