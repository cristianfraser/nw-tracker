import { z } from "zod";
import { sourceIdSchema, sourceSwitchesSchema } from "./sourceSwitches.js";
import { ingestKeyedNoticesSchema } from "./ingestNotices.js";
import { INGEST_RUN_STEP_LINE_MAX, INGEST_RUN_STEP_NOTICES_MAX, INGEST_RUN_STEP_PROBLEMS_MAX } from "./runLimits.js";

/**
 * The run protocol (docs/ingest-split-plan.md, Phase 2): the server decides WHEN a feeder runs
 * and asks it to; the feeder answers at once and reports back when the run is over.
 *
 *   server → feeder  POST <feeder>/runs                          IngestRunRequest → 202 | 409 busy | 409 already_ran
 *
 * A request is idempotent per run id: the server cannot tell a request the feeder never got from
 * one whose answer it missed (a timeout right after a wake), so it asks again with the same id.
 * The run in progress answers 202 again; a finished one answers `already_ran`, never runs twice.
 *   feeder → server  POST /api/ingest/runs/<run_id>/shape        IngestRunShape (once the poll declared its units)
 *   feeder → server  POST /api/ingest/runs/<run_id>/progress     IngestRunProgress (while it runs, the latest state; after the shape)
 *   feeder → server  POST /api/ingest/runs/<run_id>/complete     IngestRunCompletion
 */

/**
 * The polls: what the scheduler and the manual «run now» know. `nightly`: the daily run, in the
 * 22:30 slot of the hourly grid (bank sessions, every import). `hourly`: the :30 poll of the web
 * sessions the sites would rate-limit (the bank's balance poll, Lider BCI, Fintual's wallet,
 * carriers, the portals the server asks for). `mail`: the mail commands, run minutes after their
 * mail arrives (the ingest service's probe of Gmail, `FEEDER_MAIL_DUE_PATH`), and each at least
 * hourly; it has no slot of its own.
 */
export const INGEST_POLL_KINDS = ["nightly", "hourly", "mail"] as const;
export type IngestPollKind = (typeof INGEST_POLL_KINDS)[number];

export function isIngestPollKind(v: unknown): v is IngestPollKind {
  return typeof v === "string" && (INGEST_POLL_KINDS as readonly string[]).includes(v);
}

/**
 * What a run row and a run request can be: a poll, or `unit` — one unit of a poll run alone, by
 * hand (docs/ingest-diagnostics-plan.md, part 4). A unit run names its poll and its unit; it is
 * never scheduled, and no poll's decision, badge or «previous run» reads it.
 */
export const INGEST_RUN_KINDS = [...INGEST_POLL_KINDS, "unit"] as const;
export type IngestRunKind = (typeof INGEST_RUN_KINDS)[number];

/** The poll a run belongs to: its own kind for a poll, the named poll for a unit run. */
export function ingestRunPoll(r: { kind: IngestRunKind; poll?: IngestPollKind | null }): IngestPollKind {
  if (r.kind !== "unit") return r.kind;
  if (!r.poll) throw new Error("a unit run names its poll");
  return r.poll;
}

export const INGEST_RUNS_API_PATH = "/api/ingest/runs";

/** The feeder's own endpoint for run requests. */
export const FEEDER_RUNS_PATH = "/runs";

/**
 * The feeder's mail probe: one Gmail connection reads what arrived since the last probe and
 * answers which mail commands are due (`MailDueAnswer`); the server queues a `mail` run only when
 * some are. The probe keeps its own state (what it has read, what is due); a mail run clears a
 * command only when that command succeeds.
 */
export const FEEDER_MAIL_DUE_PATH = "/mail/due";

export const mailDueAnswerSchema = z
  .object({
    /** The mail commands (atom ids) due now, each with why (new mail matched, an hour since its last run). */
    due: z.array(z.object({ atom: z.string().min(1), reason: z.string().min(1) }).strict()),
    /** How long the probe took, for the log. */
    ms: z.number().nonnegative(),
    /**
     * The probe failed: `due` is then what the stored state says without reading Gmail (the
     * commands past their hourly floor), so a broken probe never stops the mail; the server still
     * counts the tick as failed.
     */
    probe_error: z.string().min(1).optional(),
  })
  .strict();
export type MailDueAnswer = z.infer<typeof mailDueAnswerSchema>;

/**
 * An hourly poll may also open the bank: `balance-poll` logs in, sends the product summary
 * (`bank.product_summary`) and reads the movements of only the products whose balance the server
 * says disagrees with the app. The nightly always fetches everything.
 */
export const SANTANDER_FETCH_MODES = ["balance-poll"] as const;

export type SantanderFetchMode = (typeof SANTANDER_FETCH_MODES)[number];

/**
 * Lider BCI's card site (`fetch:lider-bci` + `import:lider-movements`): the nightly always reads
 * it; an hourly poll reads it when the server asks (`lider_fetch`). A bank session the feeder
 * opens no sooner than this after the last attempt, and never while a latch stands: a rejected
 * clave (the bank blocks it after three failures) until the clave is replaced; `hand_check` (the
 * saved session ended, or the site shows its bot check, which only a person answers) until someone
 * signs in with {@link LIDER_HAND_CHECK_COMMAND}. That is only an installation that switched
 * `solve_bot_check` off; where the program passes the check (the default) there is `turnstile` instead: a check it failed, for `LIDER_TURNSTILE_LATCH_HOURS`
 * (the nightly retries past that one).
 */
export const LIDER_MIN_GAP_AFTER_ATTEMPT_MINUTES = 35;
export const LIDER_TURNSTILE_LATCH_HOURS = 20;
export const LIDER_LATCHES = ["login_rejected", "hand_check", "turnstile"] as const;
/** Signs in to Lider BCI's site with a person at the screen (`ingest/python/lider_hand_check.py` prints the same). */
export const LIDER_HAND_CHECK_COMMAND = "npm run fetch:lider-bci -w nw-tracker-ingest -- --hand-check";

/**
 * The hourly step that reads the bank's promotions page (`fetch:santander-promos`). A stored label
 * (labels never change): the server finds the last read of the page by it in the runs' steps.
 */
export const SANTANDER_PROMOS_STEP_LABEL = "Santander promotions";
/**
 * The step that reads Fintual's goals (`import:fintual-goals`), and the unit of the full sources poll it
 * runs in. Stored, like every label: the server finds the read's failures by them (`fintualGoalsRead.ts`),
 * and asks for the unit on the goals' own evening schedule.
 */
export const FINTUAL_GOALS_STEP_LABEL = "Fintual goals (apply)";
export const FINTUAL_GOALS_UNIT = "fintual-goals";
export type LiderLatch = (typeof LIDER_LATCHES)[number];

export const ingestRunRequestSchema = z
  .object({
    run_id: z.number().int().positive(),
    /**
     * The queue job this run is (docs/job-queue-plan.md): the feeder heartbeats it while the run
     * lasts (`jobs.ts`). Null from a server before the queue.
     */
    job_id: z.number().int().positive().nullable().default(null),
    kind: z.enum(INGEST_RUN_KINDS),
    /** A `unit` run only: the poll whose unit it is, and the unit's id (a key of that poll's unit table). */
    poll: z.enum(INGEST_POLL_KINDS).optional(),
    unit: z.string().min(1).optional(),
    /** Why the server asked now (the slot, a wake after a missed slot…), for the feeder's log. */
    reason: z.string().min(1),
    /** Hourly only: the balance poll the server wants in this poll, and why. */
    santander_fetch: z
      .object({ mode: z.enum(SANTANDER_FETCH_MODES), reason: z.string().min(1) })
      .strict()
      .nullable(),
    /**
     * Hourly only: why the server did not ask for the balance poll (the daily run is near, the
     * bank was tried moments ago, the login is latched), for the run's shape. Left out when it
     * asked, on the nightly, and by a server before skip reasons.
     */
    santander_skip: z.string().min(1).optional(),
    /**
     * Nightly only: read the pension fund manager's certificates this run, and why (from the 10th
     * of a month until a read imports new rows cleanly). Absent = no.
     */
    afp_uno_fetch: z.object({ reason: z.string().min(1) }).strict().nullable().default(null),
    /**
     * Nightly only: read the unemployment fund's (AFC) balance and certificate this run, and why —
     * from the 14th of the month after a payroll month whose contribution is not in the ledger
     * (`expected_period`, YYYY-MM) until it is; `overdue` once that following month has ended.
     * Absent = no.
     */
    afc_fetch: z
      .object({
        reason: z.string().min(1),
        expected_period: z.string().regex(/^\d{4}-\d{2}$/).nullable().default(null),
        overdue: z.boolean().default(false),
      })
      .strict()
      .nullable()
      .default(null),
    /**
     * Nightly only: import the payslips this run, and first read the payroll portal when `fetch`
     * (from the 1st through the 15th of a month, for the previous month: `period`, YYYY-MM; the
     * feeder skips the portal once it holds the portal's copy of that month). Absent = no.
     */
    payslips: z
      .object({
        fetch: z.boolean(),
        reason: z.string().min(1),
        period: z.string().regex(/^\d{4}-\d{2}$/).nullable().default(null),
      })
      .strict()
      .refine((p) => !p.fetch || p.period !== null, { message: "a payslips fetch names its period" })
      .nullable()
      .default(null),
    /**
     * Either kind: read the mortgage lender's portal this run, and why — `quote` from 07:00 on the
     * 11th until the cycle's cuota is quoted, `posted` once a payment receipt has arrived for a cuota
     * the ledger lacks. Absent = no.
     */
    metlife_read: z
      .object({ mode: z.enum(["quote", "posted"]), reason: z.string().min(1) })
      .strict()
      .nullable()
      .default(null),
    /** Hourly only: read Lider BCI's card site this poll, and why (`decideLiderPoll`). Absent = no. */
    lider_fetch: z.object({ reason: z.string().min(1) }).strict().nullable().default(null),
    /** Hourly only: why the server did not ask for the Lider BCI read (like `santander_skip`). */
    lider_skip: z.string().min(1).optional(),
    /**
     * Hourly only: read the bank's promotions page this poll, and why (`decideSantanderPromosRead`:
     * once a Chile day from 07:00, and again once the stored promotion has ended). Absent = no.
     */
    santander_promos_fetch: z.object({ reason: z.string().min(1) }).strict().nullable().default(null),
    /** Hourly only: why the server did not ask for the promotions read (like `santander_skip`). */
    santander_promos_skip: z.string().min(1).optional(),
    /**
     * A run the user started by hand («Run now», the queue's Retry): the runner skips the
     * preventive bank guards (the 35-minute gap, the bank's run guard, the Turnstile latch) and
     * keeps the serious ones (a rejected clave). Left out on a scheduled run.
     */
    manual: z.literal(true).optional(),
  })
  .strict()
  .refine((r) => r.kind === "unit" ? r.poll !== undefined && r.unit !== undefined : r.poll === undefined && r.unit === undefined, {
    message: "a unit run names its poll and its unit; a poll run names neither",
  })
  .refine((r) => pollOfRequest(r) === "hourly" || r.lider_fetch === null, {
    message: "only an hourly run takes a lider_fetch (the nightly always reads Lider BCI)",
  })
  .refine((r) => pollOfRequest(r) === "hourly" || r.santander_fetch === null, {
    message: "only an hourly run takes a santander_fetch",
  })
  .refine((r) => pollOfRequest(r) === "hourly" || (r.santander_skip === undefined && r.lider_skip === undefined), {
    message: "only an hourly run takes a santander_skip or a lider_skip",
  })
  .refine((r) => r.santander_fetch === null || r.santander_skip === undefined, {
    message: "a santander_fetch and a santander_skip exclude each other",
  })
  .refine((r) => r.lider_fetch === null || r.lider_skip === undefined, {
    message: "a lider_fetch and a lider_skip exclude each other",
  })
  .refine((r) => pollOfRequest(r) === "hourly" || (r.santander_promos_fetch === null && r.santander_promos_skip === undefined), {
    message: "only an hourly run takes a santander_promos_fetch or a santander_promos_skip",
  })
  .refine((r) => r.santander_promos_fetch === null || r.santander_promos_skip === undefined, {
    message: "a santander_promos_fetch and a santander_promos_skip exclude each other",
  })
  .refine((r) => pollOfRequest(r) === "nightly" || r.afp_uno_fetch === null, {
    message: "only a nightly run takes an afp_uno_fetch",
  })
  .refine((r) => pollOfRequest(r) === "nightly" || r.afc_fetch === null, {
    message: "only a nightly run takes an afc_fetch",
  })
  .refine((r) => pollOfRequest(r) === "nightly" || r.payslips === null, {
    message: "only a nightly run takes payslips",
  });

/** The poll a request belongs to (a unit run's named poll; a malformed unit request, checked by the refinement above, reads as its kind). */
function pollOfRequest(r: { kind: IngestRunKind; poll?: IngestPollKind }): IngestPollKind {
  return r.kind === "unit" ? (r.poll ?? "hourly") : r.kind;
}

export type IngestRunRequest = z.infer<typeof ingestRunRequestSchema>;

/** 409 body: the feeder is already running something. */
export const feederBusySchema = z
  .object({
    error: z.literal("busy"),
    running: z
      .object({ run_id: z.number().int().positive().nullable(), kind: z.string(), started_at: z.iso.datetime({ offset: true }) })
      .strict(),
  })
  .strict();

/** 409 body: the feeder already ran this run id; its report is on the way (or was delivered). */
export const feederAlreadyRanSchema = z
  .object({ error: z.literal("already_ran"), run_id: z.number().int().positive() })
  .strict();

export { INGEST_RUN_STEP_LINE_MAX, INGEST_RUN_STEP_NOTICES_MAX, INGEST_RUN_STEP_PROBLEMS_MAX } from "./runLimits.js";

/**
 * A failed step's failure that is not loud (`IngestRunStep.failure`):
 * - `log`: the step's atom declares its failure quiet (a read the user does not need to be told
 *   failed: the bank's promotions page);
 * - `latched`: the bank's login is latched off (`ingest/src/loginLatch.ts`), which the report's
 *   bank state already raises as `bank-login:<bank>`: one cause, one notification.
 */
export const INGEST_RUN_STEP_FAILURES = ["log", "latched"] as const;
export type IngestRunStepFailure = (typeof INGEST_RUN_STEP_FAILURES)[number];

/**
 * What a failed step's failure is, decided where the error is known (`ingest/src/stepFailure.ts`:
 * an error class such as Playwright's `TimeoutError`, or a fetcher's own typed throw), never read
 * off its text (`IngestRunStep.failure_class`). The triage's `ingest-unit:` rules read it
 * (`server/src/conditionTriage/families/ingestUnit.ts`). A failure no source classified carries
 * none: unknown, possibly a code bug.
 * - `transient` — it clears by itself at a later run: `timeout` (a page load, navigation or wait ran
 *   out), `challenge_token` (a bot check issued no token: Lider BCI's Turnstile, with `solve_bot_check` on), `min_gap` (the
 *   fetcher's run guard refused a read too soon after the previous one), `form_input` (a login
 *   field held something else after typing: an auto-formatter merged it).
 * - `needs_owner` — a person must act: `passkey` (the site asks for this device's passkey),
 *   `credentials_rejected` (the stored password was refused), `api_key_rejected` (the stored API key was refused: there
 *   is no password to check, the step's line names the command that stores a new one), `login_challenge` (the site asks to
 *   confirm the login: a push, a code or a bot check), `not_installed` (a program the step runs is
 *   not on this computer; the step's own line names the command that installs it), `not_set_up` (a
 *   setting only the person knows is missing from the source's file; the step's line names it).
 */
export const INGEST_STEP_TRANSIENT_KINDS = ["timeout", "challenge_token", "min_gap", "form_input"] as const;
export const INGEST_STEP_NEEDS_OWNER_KINDS = ["passkey", "credentials_rejected", "api_key_rejected", "login_challenge", "not_installed", "not_set_up"] as const;

export const ingestStepFailureClassSchema = z.discriminatedUnion("class", [
  z.object({ class: z.literal("transient"), kind: z.enum(INGEST_STEP_TRANSIENT_KINDS) }).strict(),
  z.object({ class: z.literal("needs_owner"), kind: z.enum(INGEST_STEP_NEEDS_OWNER_KINDS) }).strict(),
]);
export type IngestStepFailureClass = z.infer<typeof ingestStepFailureClassSchema>;

/**
 * One step of a run. Strict: a server refuses a key it does not know, so a field is added as
 * optional and left out when empty — an older feeder's report still parses, and a newer feeder's
 * report without the field still reaches an older server.
 */
export const ingestRunStepSchema = z
  .object({
    label: z.string().min(1),
    ok: z.boolean(),
    seconds: z.number().nonnegative(),
    /** Why a step failed, in its own words (the run message lists them under the step). */
    problems: z.array(z.string().min(1).max(INGEST_RUN_STEP_LINE_MAX)).max(INGEST_RUN_STEP_PROBLEMS_MAX).optional(),
    /**
     * What the user should see although nothing failed (a file the inbox organizer held), on a
     * passed or a failed step: listed under the step, and notified once, when no recent run said it.
     */
    notices: z.array(z.string().min(1).max(INGEST_RUN_STEP_LINE_MAX)).max(INGEST_RUN_STEP_NOTICES_MAX).optional(),
    /**
     * What the report keeps and asks nobody to look at: a finding that is its own condition already, an
     * old mail recorded as unread for good. Listed under the step, never notified. Left out when empty.
     */
    logged: z.array(z.string().min(1).max(INGEST_RUN_STEP_LINE_MAX)).max(INGEST_RUN_STEP_NOTICES_MAX).optional(),
    /**
     * The runner killed the step at its time limit (`ok` is false then). Left out when the step
     * did not time out, so an older server still parses the report.
     */
    timed_out: z.literal(true).optional(),
    /**
     * Why a failed step's failure is not loud ({@link INGEST_RUN_STEP_FAILURES}). Only on a failed
     * step, so an older server still parses the report of a run where it passed. A poll whose only
     * failed steps carry one is recorded as a keyless `log` and starts no outage (`dailyRunLog.ts`),
     * and the step raises no `ingest-unit:` key; it is still no pass of its label.
     */
    failure: z.enum(INGEST_RUN_STEP_FAILURES).optional(),
    /**
     * What the failure is ({@link ingestStepFailureClassSchema}), when its source classified it.
     * Only on a failed step, and left out when unclassified, so an older server still parses the
     * report of a run where it passed or failed unclassified (the skew rule of `failure`). A
     * failure every part of which was transient is `transient`; one part needing the owner makes it
     * `needs_owner`; an unclassified part leaves it out. Decides nothing in the run's recording: the
     * step is loud or quiet by `failure` alone.
     */
    failure_class: ingestStepFailureClassSchema.optional(),
    /**
     * What the step staged or wrote, when it reported a count (documents staged + rows inserted);
     * left out by a step that reports none, so «nothing new» is only ever said of a step that counted.
     */
    found: z.number().int().nonnegative().optional(),
    /** An import that found nothing staged to import, and why («no staged receipts»); `found` is 0 then. */
    nothing: z.string().min(1).max(INGEST_RUN_STEP_LINE_MAX).optional(),
    /**
     * A mail step whose first read of an inbox is being made (`ingest/src/email/historyRead.ts`): the
     * months of history read so far, of all, over its senders ({@link joinedFirstRead}). Left out once
     * every inbox was read before this run.
     */
    first_read: z.object({ done: z.number().int().nonnegative(), total: z.number().int().positive() }).strict().optional(),
    /** The unit (`run.units[].id`) the step ran in; left out by a feeder before the run shape. */
    unit: z.string().min(1).optional(),
    /**
     * The keyed notices the step judged (`ingestNotices.ts`): the families it evaluated this run and
     * the `ingest-notice:` keys that stand. Left out when the step judged none, so an older server
     * still parses the report of a step without them (the skew rule of `notices`). Never in
     * `notices`: a keyed notice is its own condition, not the run's.
     */
    keyed_notices: ingestKeyedNoticesSchema.optional(),
  })
  .strict();

export type IngestRunStep = z.infer<typeof ingestRunStepSchema>;

/** Why Santander's login is latched off (`ingest/src/loginLatch.ts`). */
export const SANTANDER_LOGIN_LATCHES = ["credentials", "challenge"] as const;
export type SantanderLoginLatch = (typeof SANTANDER_LOGIN_LATCHES)[number];

/**
 * The feeder's own facts about the bank, read when the run ends; the server decides the next
 * balance poll from them. `last_attempt_at`: the newest login attempt (any outcome);
 * `last_success_at`: the newest successful card-feed fetch; `login_latched`: the stored password
 * was rejected and logins are off until it is replaced. Unknown keys are dropped, not refused:
 * runs recorded before the catch-up and payday fetches were retired carry their markers.
 */
export const santanderStateSchema = z.object({
  last_attempt_at: z.iso.datetime({ offset: true }).nullable(),
  last_success_at: z.iso.datetime({ offset: true }).nullable(),
  login_latched: z.boolean(),
  /**
   * Why the login is latched, while it is: `credentials` (the clave was rejected; a new one in the
   * Keychain clears it) or `challenge` (the bank asked to confirm the login; a forced run by hand
   * clears it). Left out when not latched, and by a feeder before it (`bank-login:santander`
   * raises on `login_latched` either way).
   */
  login_latch: z.enum(SANTANDER_LOGIN_LATCHES).optional(),
});

export type SantanderState = z.infer<typeof santanderStateSchema>;

/**
 * What became of the run's bank fetch. `vetoed`: the feeder declined a fetch the server asked for
 * (the login is latched, or the bank was tried moments ago) — it did not count as an attempt.
 */
export const santanderFetchOutcomeSchema = z
  .object({
    mode: z.enum(["nightly", ...SANTANDER_FETCH_MODES]),
    outcome: z.enum(["ok", "failed", "vetoed"]),
    note: z.string().nullable(),
  })
  .strict();

export type SantanderFetchOutcome = z.infer<typeof santanderFetchOutcomeSchema>;

/**
 * The feeder's facts about Lider BCI's site, read when the run ends; the server decides the next
 * hourly read from them. `last_attempt_at`: the newest fetch the runner started (any outcome);
 * `last_success_at`: the newest fetch that staged a listing; `latched`: a latch the fetcher wrote
 * that still stands (`LIDER_LATCHES`), or null.
 */
export const liderStateSchema = z
  .object({
    last_attempt_at: z.iso.datetime({ offset: true }).nullable(),
    last_success_at: z.iso.datetime({ offset: true }).nullable(),
    latched: z.enum(LIDER_LATCHES).nullable(),
  })
  .strict();

export type LiderState = z.infer<typeof liderStateSchema>;

/**
 * What became of the run's Lider BCI fetch. `turnstile`: the program did not pass Cloudflare's check
 * (`solve_bot_check` on; the fetcher latched itself off); `vetoed`: the feeder declined a read the server asked for (a latch,
 * or the site was tried moments ago) — not an attempt.
 */
export const liderFetchOutcomeSchema = z
  .object({
    mode: z.enum(["nightly", "poll"]),
    outcome: z.enum(["ok", "failed", "turnstile", "vetoed"]),
    note: z.string().nullable(),
  })
  .strict();

export type LiderFetchOutcome = z.infer<typeof liderFetchOutcomeSchema>;

/**
 * The stages a poll lays its units out in (docs/ingest-polls-plan.md, «Parallel lanes»): what
 * starts with the run, the inbox and the card feeds, what settles once they are in, the brokers
 * and portals, and the closing step. A unit's stage is never earlier than a unit it waits for.
 */
export const INGEST_RUN_STAGES = ["start", "feeds", "settle", "brokers", "close"] as const;
export type IngestRunStage = (typeof INGEST_RUN_STAGES)[number];

/**
 * What became of a unit: `ran` (its steps, whatever their outcome), `threw` (a bug: it settled as
 * failed), `not_started` (a unit it waits for threw).
 */
export const INGEST_RUN_UNIT_OUTCOMES = ["ran", "threw", "not_started"] as const;
export type IngestRunUnitOutcome = (typeof INGEST_RUN_UNIT_OUTCOMES)[number];

/** A step a unit's gate left out, and why. */
export const ingestRunUnitSkipSchema = z
  .object({
    label: z.string().min(1),
    reason: z.string().min(1),
    /** The source whose switch left the step out (`npm run setup`); left out for any other gate. */
    source: sourceIdSchema.optional(),
  })
  .strict();
export type IngestRunUnitSkip = z.infer<typeof ingestRunUnitSkipSchema>;

/** One unit of a run as the poll declared it (`lanes.ts`), with its outcome: the run's shape. */
export const ingestRunUnitSchema = z
  .object({
    id: z.string().min(1),
    /** The unit's name, stored English like the step labels. */
    label: z.string().min(1),
    stage: z.enum(INGEST_RUN_STAGES),
    /** The units it waits for, as declared. */
    after: z.array(z.string().min(1)),
    outcome: z.enum(INGEST_RUN_UNIT_OUTCOMES),
    /**
     * The steps its gates left out on purpose, in the order the unit passed them: the step's label
     * (stored English) and why, as the runner's log line says it. Left out when none, and by a
     * feeder before skip reasons. Never steps: no badge, count or failure reads them.
     */
    skipped: z.array(ingestRunUnitSkipSchema).optional(),
  })
  .strict();

export type IngestRunUnit = z.infer<typeof ingestRunUnitSchema>;

/** A unit as the poll declared it, before anything became of it: the run's planned shape. */
export const ingestRunPlannedUnitSchema = ingestRunUnitSchema.omit({ outcome: true, skipped: true });
export type IngestRunPlannedUnit = z.infer<typeof ingestRunPlannedUnitSchema>;

/**
 * The run's shape holds together: unit ids are unique, every `after` and every step's `unit` names
 * a unit, a unit waits only for units declared before it, and its stage is never earlier than
 * theirs. Null when it does, else why not.
 */
export function ingestRunShapeProblem(units: readonly Pick<IngestRunUnit, "id" | "stage" | "after">[], steps: readonly Pick<IngestRunStep, "label" | "unit">[] | null): string | null {
  const index = new Map<string, number>();
  for (const [i, u] of units.entries()) {
    if (index.has(u.id)) return `unit ${u.id} declared twice`;
    index.set(u.id, i);
  }
  for (const [i, u] of units.entries()) {
    for (const a of u.after) {
      const j = index.get(a);
      if (j === undefined) return `unit ${u.id} waits for unknown unit ${a}`;
      if (j >= i) return `unit ${u.id} waits for ${a}, declared after it`;
      if (INGEST_RUN_STAGES.indexOf(units[j]!.stage) > INGEST_RUN_STAGES.indexOf(u.stage)) {
        return `unit ${u.id} (${u.stage}) waits for ${a} of a later stage (${units[j]!.stage})`;
      }
    }
  }
  for (const st of steps ?? []) {
    if (st.unit !== undefined && !index.has(st.unit)) return `step «${st.label}» names unknown unit ${st.unit}`;
  }
  return null;
}

/**
 * The run's planned shape, sent by the feeder as soon as the poll has declared its units (before
 * any of them settled), so the run in flight can be drawn whole: every unit, its stage and its
 * waits. The completion's `units` are the same list with each unit's outcome.
 */
export const ingestRunShapeSchema = z
  .object({ units: z.array(ingestRunPlannedUnitSchema).min(1) })
  .strict()
  .superRefine((s, ctx) => {
    const problem = ingestRunShapeProblem(s.units, null);
    if (problem) ctx.addIssue({ code: "custom", path: ["units"], message: problem });
  });

export type IngestRunShape = z.infer<typeof ingestRunShapeSchema>;

/**
 * Where a unit stands while its run is in flight: `running` (it started, it has not settled) or its
 * outcome once settled. A unit the progress leaves out has not started.
 */
export const INGEST_RUN_UNIT_STATES = ["running", ...INGEST_RUN_UNIT_OUTCOMES] as const;
export type IngestRunUnitState = (typeof INGEST_RUN_UNIT_STATES)[number];

/** A step that started and has not ended: its unit, its label and when it started. */
export const ingestRunRunningStepSchema = z
  .object({
    unit: z.string().min(1),
    label: z.string().min(1),
    started_at: z.iso.datetime({ offset: true }),
  })
  .strict();

export type IngestRunRunningStep = z.infer<typeof ingestRunRunningStepSchema>;

/**
 * The run in flight as the feeder last saw it, sent after the shape while the run goes on: each
 * started unit's state, every step that ended (each naming its unit, in the order they ended) and
 * the steps running now (a unit also lists the steps its gates skipped). Each snapshot is whole — the latest one replaces the one before — and
 * `seq` grows with each, so one that arrives late (a retry) never replaces a newer one.
 */
export const ingestRunProgressSchema = z
  .object({
    seq: z.number().int().nonnegative(),
    units: z.array(
      z
        .object({
          id: z.string().min(1),
          state: z.enum(INGEST_RUN_UNIT_STATES),
          /** The steps its gates skipped so far, as the report's unit lists them; left out when none. */
          skipped: z.array(ingestRunUnitSkipSchema).optional(),
        })
        .strict()
    ),
    steps: z.array(ingestRunStepSchema.required({ unit: true })),
    running: z.array(ingestRunRunningStepSchema),
  })
  .strict()
  .superRefine((p, ctx) => {
    const problem = ingestRunProgressProblem(p);
    if (problem) ctx.addIssue({ code: "custom", path: ["units"], message: problem });
  });

/**
 * Several first reads shown as one: the longest history's months, and of them the share read of all.
 * Never their sum, which would name more months than the mailbox has; whole only when every one is.
 */
export function joinedFirstRead(reads: readonly { done: number; total: number }[]): { done: number; total: number } | null {
  if (reads.length === 0) return null;
  const total = Math.max(...reads.map((r) => r.total));
  const share = reads.reduce((n, r) => n + r.done, 0) / reads.reduce((n, r) => n + r.total, 0);
  return { done: Math.floor(total * share), total };
}

export type IngestRunProgress = z.infer<typeof ingestRunProgressSchema>;

/** A progress snapshot holds together on its own: each unit listed once, a running step's unit running. */
function ingestRunProgressProblem(p: Pick<IngestRunProgress, "units" | "running">): string | null {
  const state = new Map<string, IngestRunUnitState>();
  for (const u of p.units) {
    if (state.has(u.id)) return `unit ${u.id} listed twice`;
    state.set(u.id, u.state);
  }
  for (const r of p.running) {
    if (state.get(r.unit) !== "running") return `step «${r.label}» runs in unit ${r.unit}, which is not running`;
  }
  return null;
}

/**
 * A progress snapshot fits the run's planned shape: every unit it names, every step's and every
 * running step's unit is a planned unit. Null when it does, else why not.
 */
export function ingestRunProgressShapeProblem(progress: IngestRunProgress, planned: readonly IngestRunPlannedUnit[]): string | null {
  const ids = new Set(planned.map((u) => u.id));
  for (const u of progress.units) if (!ids.has(u.id)) return `unit ${u.id} is not in the run's shape`;
  for (const st of progress.steps) if (!ids.has(st.unit)) return `step «${st.label}» names unit ${st.unit}, not in the run's shape`;
  for (const r of progress.running) if (!ids.has(r.unit)) return `running step «${r.label}» names unit ${r.unit}, not in the run's shape`;
  return null;
}

export const ingestRunCompletionSchema = z
  .object({
    started_at: z.iso.datetime({ offset: true }),
    finished_at: z.iso.datetime({ offset: true }),
    /** The runner's exit status: its count of failed steps, or a crash code. */
    exit_code: z.number().int(),
    /** Each step the runner reported; null when it died before reporting any. */
    steps: z.array(ingestRunStepSchema).nullable(),
    /** A rehearsal: nothing fetched or written, and nothing to record. */
    dry_run: z.boolean(),
    /** Hourly: something was fetched or imported (a quiet poll is not recorded). */
    activity: z.boolean(),
    /** Null when the run did not try the bank. */
    santander: santanderFetchOutcomeSchema.nullable(),
    santander_state: santanderStateSchema,
    /** Null when the run did not try Lider BCI. */
    lider: liderFetchOutcomeSchema.nullable().default(null),
    /** Null from a feeder before the Lider BCI read. */
    lider_state: liderStateSchema.nullable().default(null),
    /** The run's units, in declared order; left out by a feeder before the run shape. */
    units: z.array(ingestRunUnitSchema).optional(),
    /** The installation's source switches (`sourceSwitches.ts`); left out where there is no setup file. */
    source_switches: sourceSwitchesSchema.optional(),
  })
  .strict()
  .superRefine((c, ctx) => {
    if (c.units === undefined) {
      if (c.steps?.some((s) => s.unit !== undefined)) ctx.addIssue({ code: "custom", path: ["units"], message: "steps name units but the run declares none" });
      return;
    }
    const problem = ingestRunShapeProblem(c.units, c.steps);
    if (problem) ctx.addIssue({ code: "custom", path: ["units"], message: problem });
  });

export type IngestRunCompletion = z.infer<typeof ingestRunCompletionSchema>;

/**
 * A command run by hand (`npm run <script> -w nw-tracker-ingest`, outside any run the server asked
 * for), reported as a run is: the one step it was, with what it reported, and the installation's
 * source switches. It answers no slot and is no row of `ingest_runs`; the server settles the step's
 * keyed notices as a run's and stores the switches. Strict, as a run's report is.
 */
export const ingestHandRunReportSchema = z
  .object({
    /** The `ingest/package.json` script that ran. */
    command: z.string().min(1).max(100),
    started_at: z.iso.datetime({ offset: true }),
    finished_at: z.iso.datetime({ offset: true }),
    exit_code: z.number().int(),
    /** `--dry-run`: nothing was written, and nothing is recorded. */
    dry_run: z.boolean(),
    /** The command as one step; empty when a switched-off source left it out. */
    steps: z.array(ingestRunStepSchema).max(1),
    /** The installation's source switches; left out where there is no setup file. */
    source_switches: sourceSwitchesSchema.optional(),
  })
  .strict();

export type IngestHandRunReport = z.infer<typeof ingestHandRunReportSchema>;

/** Where a hand run is reported (`POST`). */
export const INGEST_HAND_RUNS_API_PATH = `${INGEST_RUNS_API_PATH}/hand`;
