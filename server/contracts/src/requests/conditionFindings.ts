/**
 * Condition triage (docs/condition-triage-plan.md §3): what an investigation of an open condition
 * stores (`conditionFindingSubmitSchema`, posted by the worker), and the bodies of the client's
 * routes on findings (apply, answers, undo, disclosure, investigate now, fix kinds).
 */
import { z } from "zod";
import { currencyCodeSchema, isoDateSchema } from "../formats/schemas.js";
import { movementCreateBodySchema } from "./movements.js";
import { isFactAction } from "../triageActions.js";

export const TRIAGE_VERDICTS = ["data_fix", "code_bug", "transient", "unknown"] as const;
export type TriageVerdict = (typeof TRIAGE_VERDICTS)[number];

export const TRIAGE_CONFIDENCES = ["high", "medium", "low"] as const;

/**
 * How far the triage goes with a condition family (docs/everything-attention-plan.md §4):
 * `synthetic` — coded rules, then a synthetic reproduction and the model; `rules` — coded rules only
 * (disclosure `none`: nothing leaves the machine); `none` — never triaged, for the reason its spec
 * states.
 */
export const TRIAGE_TIERS = ["synthetic", "rules", "none"] as const;
export type TriageTier = (typeof TRIAGE_TIERS)[number];

/** One condition family: the key prefix it is found by, its tier, and why when it is never triaged. */
export type TriageFamilySpec = { prefix: string; tier: "synthetic" | "rules" } | { prefix: string; tier: "none"; reason: string };

/**
 * Every condition family the server raises or will raise (the condition-key list of .claude/rules/conditions.md and the
 * planned families of docs/everything-attention-plan.md §2), each with its tier. A key belongs to the
 * spec with the longest prefix it starts with (`scheduler-run:condition-triage-pick` before
 * `scheduler-run:`). A key listed in that rule file without a spec here is a failing test.
 */
export const TRIAGE_FAMILY_SPECS = [
  { prefix: "broker-holding:", tier: "synthetic" },
  { prefix: "broker-balance:", tier: "rules" },
  { prefix: "grocery-receipt:", tier: "rules" },
  { prefix: "broker-mail:", tier: "rules" },
  { prefix: "error:", tier: "rules" },
  { prefix: "error:overflow", tier: "none", reason: "a count of held-back signatures, not one error: each is in runtime_error_signatures" },
  { prefix: "scheduler-run:", tier: "rules" },
  { prefix: "scheduler-run:condition-triage-pick", tier: "none", reason: "the triage's own pick failing: triaging it would loop" },
  { prefix: "scheduler-next:", tier: "none", reason: "operational: the scheduler's message says what to do" },
  { prefix: "cache-warm", tier: "rules" },
  { prefix: "check-failed:", tier: "rules" },
  { prefix: "job-overdue:", tier: "rules" },
  { prefix: "job-waiting:", tier: "rules" },
  { prefix: "ingest:", tier: "rules" },
  { prefix: "ingest-unit:", tier: "rules" },
  { prefix: "ingest-notice:", tier: "rules" },
  { prefix: "ingest-unreachable", tier: "rules" },
  { prefix: "bank-login:", tier: "none", reason: "only the person clears a login latch; the message says what to do" },
  { prefix: "live-quote:", tier: "rules" },
  { prefix: "config:", tier: "rules" },
  { prefix: "sync:", tier: "rules" },
  { prefix: "holiday-check:", tier: "rules" },
  { prefix: "market-sessions:", tier: "rules" },
  { prefix: "shipment-carrier:", tier: "rules" },
  { prefix: "bank-cupo:", tier: "synthetic" },
  { prefix: "bank-balance:", tier: "synthetic" },
  { prefix: "mortgage-balance:", tier: "rules" },
  { prefix: "mortgage-cuota-ambiguous:", tier: "none", reason: "only the person knows which bank line paid the cuota: the loan's page asks for the pick" },
  { prefix: "loan-capital-to-confirm:", tier: "none", reason: "only the person knows whether a debit paid the down payment or a prepayment: the loan's page asks to confirm or refuse it" },
  { prefix: "mortgage-receipt-waiting:", tier: "none", reason: "ends by itself when the card's or account's document with the payment arrives" },
  { prefix: "mortgage-receipt-to-confirm:", tier: "none", reason: "only the person knows which bank line paid the receipt: the loan's page takes the tie" },
  { prefix: "mortgage-lender-waiting:", tier: "none", reason: "only the person can create the property and its loan, with the balance the message states" },
  { prefix: "mortgage-fill-stopped:", tier: "none", reason: "a prepayment to confirm or type, or a balance only the lender's papers state: the message says which, and the loan's page takes it" },
  { prefix: "mortgage-field-differs:", tier: "none", reason: "only the person knows whether what they typed or what the lender states is right: the message says where to correct it" },
  { prefix: "mortgage-cuota-day-missing:", tier: "none", reason: "only the person can state the day of the month the loan's cuota is due from: the message says where to type it" },
  { prefix: "mortgage-agreed-payment-outdated:", tier: "none", reason: "only the person or the lender can state the cuota the bank charges after a prepayment: the loan's page proposes one to confirm" },
  { prefix: "mortgage-grace-missing:", tier: "none", reason: "only the person can state the loan's months of grace and the debt its balance leaves out: the loan's page proposes them to confirm" },
  { prefix: "mortgage-charged-outside-differs:", tier: "none", reason: "only the person or the loan's contract can say which figure is wrong: the message says where to correct it" },
  { prefix: "fintual-login", tier: "none", reason: "only the person can sign in to Fintual; the message names the command" },
  { prefix: "fintual-goal-shares:", tier: "rules" },
  { prefix: "fintual-goal-nav:", tier: "rules" },
  { prefix: "fintual-certificado:", tier: "none", reason: "a goal its certificado cannot declare, or whose ledger it does not close: only the person knows what is right, and the message says what differs" },
  { prefix: "fintual-goal-name:", tier: "none", reason: "a name two goals carry, or that may be another name of a tracked one: only the person can say which goal it is, and the message says how" },
  { prefix: "broker-fund-name:", tier: "none", reason: "a company name no ticker is certain for: only the person can say which it is, and the condition itself takes the answer" },
  { prefix: "broker-fund-name-contradicted:", tier: "none", reason: "the broker prints a name beside another ticker than the one on file: only the person can say which is right, and the condition itself takes the answer" },
  { prefix: "pension-transfer:", tier: "none", reason: "one side of a change of AFP whose other side is on no certificate: only the person knows which account it was, and the message says how to enter it" },
  { prefix: "pension-history:", tier: "none", reason: "an account that opens with a balance because no document proves the years before: only the person can bring the certificates, and the message says which" },
  { prefix: "pension-pair-contradicted:", tier: "none", reason: "a transfer between two AFP that the person filed something on and newer documents contradict: only the person can say which is right, and the message says how to settle it" },
  { prefix: "retiro-unlisted:", tier: "none", reason: "only the person can see at the bank whether the money came and which credits are it; the message says how" },
  { prefix: "deposit-unlisted:", tier: "none", reason: "only the person can see at the bank which debit paid the deposit; the message says how to settle it" },
  { prefix: "card-payment-tie:", tier: "none", reason: "equal payments and a card document that states fewer without a day that decides, or a dropped purchase and several new charges that may be it: the next document or the person says which, and the message says how" },
  { prefix: "card-closed-contradicted:", tier: "none", reason: "a card the person marked as closed has a later statement, charge or payment: only the person can undo the mark or give the right day, and the message says where" },
  { prefix: "deposit-line-tie:", tier: "none", reason: "several bank movements may have paid one deposit: only the person can say which, and the message says where" },
  { prefix: "broker-lines:", tier: "none", reason: "money between the bank and an investment with one side missing: only the person can bring the document, enter the movement or say which credit is which, and the page the message names lists them" },
  { prefix: "withdrawal-answer:", tier: "none", reason: "what the person had said of a withdrawal was undone by a bank document: only the person can say it again, and the page the message names asks for it" },
  { prefix: "own-transfer:", tier: "none", reason: "a bank line names an own account and nothing on file is the other side: only the person can pair it, bring the other account's document or say what it was, and the page the message names lists them" },
  { prefix: "unemployment-fund:", tier: "rules" },
  { prefix: "unemployment-fund-month:", tier: "rules" },
  { prefix: "unemployment-fund-statements-waiting", tier: "none", reason: "a statement that contradicts another, or contributions the ledger lacks: only the person can sign in to the AFC or bring its certificate, and the message says how" },
  { prefix: "unemployment-fund-payments-waiting", tier: "none", reason: "a payment of the AFC that has no account yet, may be a withdrawal already on file, or was filed as something else: only the person can say, and the message says how" },
  { prefix: "unemployment-fund-withdrawals-differ", tier: "none", reason: "the AFC's statement and the bank disagree on what was taken out: only the person can see where the rest went, and the message says what it may be" },
  { prefix: "late-document:", tier: "rules" },
  { prefix: "late-document-check", tier: "rules" },
  { prefix: "negative-units:", tier: "rules" },
  { prefix: "position-opening:", tier: "none", reason: "shares bought before the oldest document, or typed with no purchase day: only their document, a broker read or the person can state them, and the message says how" },
  { prefix: "split-notice:", tier: "none", reason: "a trade from before a split that the broker's own notice contradicts: only the person can see which trade is wrong, and the message names the position and both counts" },
  { prefix: "cash-opening:", tier: "none", reason: "money a broker held before the oldest document: only its funding document, a broker read or the person can state it, and the message says how" },
  { prefix: "checking-anchor:", tier: "rules" },
  { prefix: "history-gaps:", tier: "none", reason: "missing history is expected, not a fault: only the missing statements fill it, and the message names the months" },
  { prefix: "foreign-keys", tier: "rules" },
  { prefix: "flow-evidence", tier: "rules" },
  { prefix: "card-history:", tier: "rules" },
  { prefix: "card-parts:", tier: "none", reason: "a line counted twice, a missing statement or a large refund: only the bank's own list says which, and the message gives the parts" },
  { prefix: "contribution-credit:", tier: "rules" },
  { prefix: "unexplained-flows:", tier: "rules" },
  { prefix: "dj1929-broker:", tier: "rules" },
  { prefix: "bank-interest:", tier: "none", reason: "a missing certificate, deposit or account is what makes it differ: only the person can bring it, and the message names the side that lacks it" },
  { prefix: "state-bonus:", tier: "none", reason: "a deposit of an APV that no account on file paid: only the person knows whether it is the State's bonus, and the condition itself takes the answer" },
  { prefix: "savings-row-kinds:", tier: "none", reason: "rows of a savings account that nothing on file classifies: only the person knows which were deposits, and the account's page asks" },
  { prefix: "reminder:", tier: "rules" },
  { prefix: "series-identity:", tier: "rules" },
  { prefix: "pl-identity:", tier: "rules" },
  { prefix: "cache-canary:", tier: "rules" },
  { prefix: "db-backup", tier: "none", reason: "operational: the backup's message says what to do" },
  { prefix: "demo-market-publish", tier: "none", reason: "operational: the publish's message says what to do" },
  { prefix: "demo-rebuild", tier: "none", reason: "operational: Render's build log says why, and nothing on the home server can be investigated" },
  { prefix: "server-down", tier: "none", reason: "the server was down: its log says why, and nothing on it can be investigated" },
  { prefix: "condition-triage", tier: "none", reason: "the triage's own failure: triaging it would loop" },
] as const satisfies readonly TriageFamilySpec[];

/** A condition family, by its prefix. */
export type TriageFamily = (typeof TRIAGE_FAMILY_SPECS)[number]["prefix"];

/** The triage's own condition (§1.6): tier `none`. */
export const CONDITION_TRIAGE_CONDITION_KEY = "condition-triage";

/**
 * The error site (`runtime_error_signatures.site`) of the triage worker's own errors, and its prefix
 * (`condition-triage-worker:<part>`): such an `error:` signature is never triaged (it would loop).
 */
export const TRIAGE_WORKER_ERROR_SITE = "condition-triage-worker";

/** Whether an error site is the triage worker's own. */
export function isTriageWorkerErrorSite(site: string): boolean {
  return site === TRIAGE_WORKER_ERROR_SITE || site.startsWith(`${TRIAGE_WORKER_ERROR_SITE}:`);
}

/** The spec of a condition key: the one with the longest prefix the key starts with, or null when no family claims it. */
export function triageFamilySpecOf(conditionKey: string): (typeof TRIAGE_FAMILY_SPECS)[number] | null {
  let best: (typeof TRIAGE_FAMILY_SPECS)[number] | null = null;
  for (const s of TRIAGE_FAMILY_SPECS) {
    if (conditionKey.startsWith(s.prefix) && (best == null || s.prefix.length > best.prefix.length)) best = s;
  }
  return best;
}

/**
 * The family of a condition key the triage may investigate by its spec (tier `synthetic` or
 * `rules`), or null (no spec, or tier `none`). A family can still set one key aside on its stored
 * state (an `error:` signature of the triage worker): the server's `conditionTriageTier` decides.
 */
export function triageFamilyOf(conditionKey: string): TriageFamily | null {
  const spec = triageFamilySpecOf(conditionKey);
  return spec == null || spec.tier === "none" ? null : spec.prefix;
}

const interestPayerFactSchema = z
  .object({ name: z.string().min(1).max(200), tax_id: z.string().min(1).max(60).nullable(), country: z.string().regex(/^[A-Z]{2}$/) })
  .strict();
const issuerFactSchema = z.object({ domicile: z.string().min(1).max(300), city: z.string().min(1).max(120) }).strict();
const taxYearSchema = z.number().int().min(2000).max(2100);

/**
 * One write a data fix makes, through the route the app already has for it. A **movement** action
 * goes in through the hand-entry path; `expect_absent` is the guard checked again at the click: a
 * movement with that day, kind and amount must not exist on the account (the mail import booked it
 * overnight). A **fact** action sets one fact through its setter — a DJ 1929 interest payer, an
 * instrument's issuer address —; `expect_current` is its guard: the fact must still be what it was
 * when the fix was proposed (null: none on file). `tax_year` is the año tributario the fact unblocks.
 */
export const triageActionSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("movement_create"),
      account_id: z.number().int().positive(),
      body: movementCreateBodySchema,
      expect_absent: z.object({ occurred_on: isoDateSchema, flow_kind: z.string().min(1), amount: z.number() }).strict(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("dj1929_interest_payer_set"),
      tax_year: taxYearSchema,
      payer_key: z.string().regex(/^(broker|bank):[a-z0-9_]+$/),
      value: interestPayerFactSchema,
      expect_current: interestPayerFactSchema.nullable(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("instrument_issuer_set"),
      tax_year: taxYearSchema,
      ticker: z.string().min(1).max(40),
      value: issuerFactSchema,
      expect_current: issuerFactSchema.nullable(),
    })
    .strict(),
]);
export type TriageAction = z.infer<typeof triageActionSchema>;
export type TriageMovementAction = Extract<TriageAction, { kind: "movement_create" }>;
export type TriageFactAction = Exclude<TriageAction, TriageMovementAction>;
export type TriageInterestPayerFact = z.infer<typeof interestPayerFactSchema>;
export type TriageIssuerFact = z.infer<typeof issuerFactSchema>;

/** The fact a fact action sets: the payer key, or the ticker. */
export function factActionSubject(a: TriageFactAction): string {
  return a.kind === "dj1929_interest_payer_set" ? a.payer_key : a.ticker;
}

export const codePointerSchema = z
  .object({ file: z.string().min(1).max(300), line: z.number().int().positive().optional(), change: z.string().max(400) })
  .strict();
export type CodePointer = z.infer<typeof codePointerSchema>;

/** Kinds of fix the server recognises, so one can earn automatic application (§4.4). Set by coded rules only. */
export const TRIAGE_FIX_PATTERNS = ["broker.listed_missing", "dj1929.interest_payer_from_file", "dj1929.issuer_from_file"] as const;
export type TriageFixPattern = (typeof TRIAGE_FIX_PATTERNS)[number];

export const TRIAGE_OPTION_IDS = ["a", "b", "c"] as const;
export type TriageOptionId = (typeof TRIAGE_OPTION_IDS)[number];

/** The judge's difference before and after the option, on the snapshot copy (§3.3). */
export const triageProofSchema = z.object({ before_diff: z.number(), after_diff: z.number(), within_tolerance: z.boolean() }).strict();
export type TriageProof = z.infer<typeof triageProofSchema>;

export const triageOptionSchema = z
  .object({
    id: z.enum(TRIAGE_OPTION_IDS),
    label: z.string().min(1).max(120),
    why: z.string().max(400),
    actions: z.array(triageActionSchema).max(5),
    code_pointers: z.array(codePointerSchema).max(5),
    pattern: z.enum(TRIAGE_FIX_PATTERNS).nullable(),
    proof: triageProofSchema.nullable(),
  })
  .strict();
export type TriageOption = z.infer<typeof triageOptionSchema>;

export const triageQuestionSchema = z
  .object({
    id: z.string().regex(/^q[1-3]$/),
    text: z.string().min(1).max(300),
    choices: z.array(z.string().min(1).max(80)).max(4),
    blocks: z.boolean(),
  })
  .strict();
export type TriageQuestion = z.infer<typeof triageQuestionSchema>;

export const triageEvidenceSchema = z
  .object({ kind: z.enum(["row", "read", "file", "hypothesis"]), ref: z.string().max(200), note: z.string().max(300) })
  .strict();
export type TriageEvidence = z.infer<typeof triageEvidenceSchema>;

/** What the model saw (§2.5): nothing, a synthetic reproduction, or the real slice by the user's click. */
export const TRIAGE_DISCLOSURES = ["none", "synthetic", "real"] as const;
export type TriageDisclosure = (typeof TRIAGE_DISCLOSURES)[number];

/** What a finding says on why it could not be investigated on synthetic data (§2.4), shown in words. */
export const triageReproductionSchema = z
  .object({
    seed: z.number().int().nullable(),
    real_signature: z.record(z.string(), z.unknown()),
    synthetic_signature: z.record(z.string(), z.unknown()).nullable(),
    differs_in: z.array(z.string()),
    widened: z.boolean(),
  })
  .strict();
export type TriageReproduction = z.infer<typeof triageReproductionSchema>;

const findingFields = {
  condition_key: z.string().min(1).max(200),
  episode_message_id: z.number().int().positive(),
  basis_message_id: z.number().int().positive(),
  verdict: z.enum(TRIAGE_VERDICTS),
  confidence: z.enum(TRIAGE_CONFIDENCES),
  summary: z.string().min(1).max(800),
  evidence: z.array(triageEvidenceSchema).max(20),
  options: z.array(triageOptionSchema).max(3),
  questions: z.array(triageQuestionSchema).max(3),
  missing_evidence: z.string().max(400).nullable(),
  expect_by: isoDateSchema.nullable(),
  answers_seen: z.array(z.number().int().positive()),
  disclosure: z.enum(TRIAGE_DISCLOSURES),
  reproduced: z.boolean().nullable(),
  reproduction: triageReproductionSchema.nullable(),
  model: z.string().min(1).max(80),
  snapshot_at: z.iso.datetime({ offset: true }),
  job_id: z.number().int().positive(),
};

/** The rules every finding obeys, whoever wrote it (§3.1). */
function checkFindingShape(
  f: { verdict: TriageVerdict; options: TriageOption[]; questions: TriageQuestion[]; missing_evidence: string | null; expect_by: string | null },
  ctx: z.RefinementCtx
): void {
  const issue = (message: string, path: (string | number)[]) => ctx.addIssue({ code: "custom", message, path });
  for (const [i, o] of f.options.entries()) {
    if (o.actions.length > 0 && f.verdict !== "data_fix") issue("only a data_fix option carries actions", ["options", i, "actions"]);
    if (o.code_pointers.length > 0 && f.verdict !== "code_bug") issue("only a code_bug option carries code pointers", ["options", i, "code_pointers"]);
    // A by-hand option (a data fix with no action) is done by the person: never a kind of fix the ladder counts.
    if (o.pattern != null && o.actions.length === 0) issue("a by-hand option (no actions) carries no fix pattern", ["options", i, "pattern"]);
    const facts = o.actions.filter(isFactAction).length;
    if (facts > 0 && facts < o.actions.length) issue("an option writes movements or sets facts, not both", ["options", i, "actions"]);
  }
  if ((f.verdict === "data_fix" || f.verdict === "code_bug") && f.options.length === 0) issue(`a ${f.verdict} finding needs an option`, ["options"]);
  if ((f.verdict === "transient" || f.verdict === "unknown") && f.options.length > 0) issue(`a ${f.verdict} finding has no options`, ["options"]);
  if ((f.verdict === "transient") !== (f.expect_by != null)) issue("expect_by goes with a transient finding, and only with it", ["expect_by"]);
  if (f.verdict === "unknown" && f.questions.length === 0 && f.missing_evidence == null) {
    issue("an unknown finding asks a question or says what evidence would decide it", ["missing_evidence"]);
  }
  const ids = f.options.map((o) => o.id);
  if (new Set(ids).size !== ids.length) issue("option ids repeat", ["options"]);
  const qids = f.questions.map((q) => q.id);
  if (new Set(qids).size !== qids.length) issue("question ids repeat", ["questions"]);
}

/** `POST /api/conditions/findings` (worker): one finding of one condition's episode. */
export const conditionFindingSubmitSchema = z.object(findingFields).strict().superRefine(checkFindingShape);
export type ConditionFindingSubmit = z.infer<typeof conditionFindingSubmitSchema>;

/** `POST /api/conditions/findings/:id/apply`: preview (`dry_run`) or apply one option. */
export const conditionFindingApplySchema = z.object({ option: z.enum(TRIAGE_OPTION_IDS), dry_run: z.boolean() }).strict();
export type ConditionFindingApplyInput = z.input<typeof conditionFindingApplySchema>;

/** `POST /api/conditions/answers`: answers to a finding's questions and a free note (`question_id` null). */
export const conditionAnswersSchema = z
  .object({
    condition_key: z.string().min(1).max(200),
    finding_id: z.number().int().positive().nullable(),
    answers: z
      .array(z.object({ question_id: z.string().regex(/^q[1-3]$/).nullable(), text: z.string().trim().min(1).max(1000) }).strict())
      .min(1)
      .max(4),
  })
  .strict();
export type ConditionAnswersInput = z.input<typeof conditionAnswersSchema>;

/** `POST /api/conditions/triage`: «Investigate now» on one open condition. */
export const conditionTriageNowSchema = z.object({ condition_key: z.string().min(1).max(200) }).strict();
export type ConditionTriageNowInput = z.input<typeof conditionTriageNowSchema>;

/** `POST /api/conditions/findings/:id/disclosure`: the choice on a finding that did not reproduce (§2.5). */
export const conditionDisclosureSchema = z.object({ level: z.enum(["local", "real"]) }).strict();
export type ConditionDisclosureInput = z.input<typeof conditionDisclosureSchema>;

/** `PATCH /api/conditions/fix-patterns/:pattern`: a kind of fix switched to automatic, or back to asking. */
export const triageFixPatternPatchSchema = z
  .object({
    mode: z.enum(["auto", "ask"]),
    /** In the currency's own units (US$200 is `{amount: 200, currency: "usd"}`), stored as its coins. */
    max_amount: z.object({ amount: z.number().positive(), currency: currencyCodeSchema }).strict().nullable().optional(),
    max_shares: z.number().positive().nullable().optional(),
  })
  .strict();
export type TriageFixPatternPatchInput = z.input<typeof triageFixPatternPatchSchema>;

/** `POST /api/conditions/findings/:id/review`: build the review of one option (§4.7). */
export const conditionFixReviewBuildSchema = z.object({ option: z.enum(TRIAGE_OPTION_IDS) }).strict();
export type ConditionFixReviewBuildInput = z.input<typeof conditionFixReviewBuildSchema>;

const reviewFieldSchema = z.object({ endpoint: z.string().min(1).max(200), path: z.string().min(1).max(500) }).strict();

/**
 * `PUT /api/conditions/findings/:id/review` (worker): a review built, or failed. The captures are
 * files the worker wrote in the review's folder (`<triage dir>/reviews/<finding id>/`), named here.
 */
export const conditionFixReviewSubmitSchema = z
  .object({
    option_id: z.enum(TRIAGE_OPTION_IDS),
    kind: z.enum(["code", "data"]),
    status: z.enum(["ready", "failed"]),
    branch: z.string().regex(/^triage\/\d+$/).nullable(),
    explanation: z
      .object({
        what_went_wrong: z.string().min(1).max(2000),
        why: z.string().min(1).max(2000),
        the_fix: z.string().min(1).max(1000),
        what_else: z.string().min(1).max(2000),
        the_test: z.string().min(1).max(1000),
      })
      .strict()
      .nullable(),
    predicted: z.array(reviewFieldSchema).max(200),
    measured: z.array(reviewFieldSchema.extend({ before: z.unknown(), after: z.unknown() }).strict()).max(500),
    judge: z.object({ before_diff: z.number(), after_diff: z.number(), within_tolerance: z.boolean() }).strict().nullable(),
    captures: z
      .array(
        z
          .object({
            name: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,99}$/),
            page: z.string().min(1).max(200),
            kind: z.enum(["before", "after", "diff", "gif_before", "gif_after"]),
            unchanged: z.boolean(),
          })
          .strict()
      )
      .max(40),
    diff_text: z.string().max(200_000).nullable(),
    error: z.string().max(2000).nullable(),
  })
  .strict();
export type ConditionFixReviewSubmit = z.infer<typeof conditionFixReviewSubmitSchema>;

/** `POST /api/conditions/findings/:id/review/acknowledge`: «I've seen this» on a review's unpredicted change (§4.6). */
export const conditionFixReviewAcknowledgeSchema = z.object({ option: z.enum(TRIAGE_OPTION_IDS) }).strict();
export type ConditionFixReviewAcknowledgeInput = z.input<typeof conditionFixReviewAcknowledgeSchema>;

/** One option whose fix review the user asked for (§4.7: a finding with several options builds each on demand). */
export const conditionReviewRequestSchema = z
  .object({ finding_id: z.number().int().positive(), option_id: z.enum(TRIAGE_OPTION_IDS) })
  .strict();
export type ConditionReviewRequest = z.infer<typeof conditionReviewRequestSchema>;

/**
 * A `condition.triage` job's payload: the keys the 07:40 pick chose, those asked for by hand, and the
 * fix reviews asked for.
 */
export const conditionTriageJobPayloadSchema = z
  .object({
    keys: z.array(z.string().min(1)),
    manual_keys: z.array(z.string().min(1)),
    reviews: z.array(conditionReviewRequestSchema),
  })
  .strict();
export type ConditionTriageJobPayload = z.infer<typeof conditionTriageJobPayloadSchema>;

/** One condition the worker takes up, as the snapshot route hands it out. */
export const conditionTriageTargetSchema = z
  .object({
    key: z.string().min(1),
    episode_message_id: z.number().int().positive(),
    newest_message_id: z.number().int().positive(),
    reason: z.enum(["no_finding", "notified_again", "answered", "expect_by_passed", "unconfirmed", "manual"]),
    /** What the model may see: a synthetic reproduction, or real figures once the user chose so (§2.5). */
    disclosure: z.enum(["synthetic", "real"]),
  })
  .strict();
export type ConditionTriageTarget = z.infer<typeof conditionTriageTargetSchema>;

/** `POST /api/conditions/triage/snapshot` (worker): the job's snapshot copy and what to look at. */
export const conditionTriageSnapshotRequestSchema = z.object({ job_id: z.number().int().positive() }).strict();
export const conditionTriageSnapshotResponseSchema = z
  .object({
    path: z.string().min(1),
    /** When the snapshot was taken (ISO instant). */
    taken_at: z.iso.datetime({ offset: true }),
    /** The change log's head when it was taken. */
    change_head: z.number().int().nonnegative(),
    targets: z.array(conditionTriageTargetSchema),
    /** The fix reviews to build on the snapshot (each one still `building`). */
    reviews: z.array(conditionReviewRequestSchema),
  })
  .strict();
export type ConditionTriageSnapshotResponse = z.infer<typeof conditionTriageSnapshotResponseSchema>;

export const CONDITION_TRIAGE_OUTCOMES = ["finding", "no_answer", "not_reached", "yielded", "skipped", "failed"] as const;

/**
 * The `result` of a completed `condition.triage` job (`POST /api/jobs/:id/complete`): what became of
 * each condition it took up. `failure` names why the whole job failed (with `ok: false`).
 */
export const conditionTriageJobResultSchema = z
  .object({
    conditions: z.array(
      z
        .object({
          key: z.string().min(1),
          episode_message_id: z.number().int().positive(),
          outcome: z.enum(CONDITION_TRIAGE_OUTCOMES),
          detail: z.string().max(500).nullable(),
        })
        .strict()
    ),
    /** The job gave way to a deploy before it was done: what it did not reach is taken up by the next job. */
    yielded: z.boolean(),
    failure: z.string().max(500).nullable(),
  })
  .strict();
export type ConditionTriageJobResult = z.infer<typeof conditionTriageJobResultSchema>;
