import { z } from "zod";
import { currencyCodeSchema, yearMonthSchema } from "./formats/index.js";
import { ingestKeyedNoticesSchema } from "./ingestNotices.js";
import { TRACKING_READERS } from "./kinds/purchaseShipments.js";

/**
 * Server tasks a feeder run asks for: work on the server's own data that belongs in a
 * run's sequence — after the card feed lands, after the receipts are sent — and that only the
 * server may do, since it is the one process that writes the database.
 *
 *   feeder → server  POST /api/ingest/tasks/<task>   IngestTaskRequest → IngestTaskResult
 *
 * `cc_payment_mirrors`: pair checking debits with the card payments they paid and convert each
 * pair into a `pago_tarjeta` transfer. `synthetic_cc_payments_check`: fail when a card payment
 * synthesized from a receipt is missing from the paying account's bank documents although they cover
 * its deadline, or one entered by hand has no card line by its own. `synthetic_retiros_check`: give a
 * retiro written from its mail the bank credits that add up to it, and raise `retiro-unlisted:` for
 * one no bank document lists although they cover its deadline (`dry_run` reports only). `cc_bank_cupo_check`: judge the
 * bank's latest stated cupo against what the app says each card owes. `mortgage_card_match_check`:
 * fail when a recent mortgage cuota has no card line, or a mortgage card line no cuota, past its deadline.
 * `ledger_integrity_check`: units never below zero, the checking anchor the cartolas derive, links that
 * resolve; each finding a keyed notification (`logged`), the task failing only when it cannot run.
 * `contribuciones_bills`: write an owned property's contribuciones bill from the Tesorería payment
 * that pays a cuota (`dry_run` reports only; payments left for a person are `notices`).
 *
 * The mail pairers' work over what is stored, without a send (a send still does the same after it
 * stores its rows): `transfer_notices_settle` rebuilds every transfer-notice pairing, writes the
 * movement of a fresh notice no bank row lists yet, re-dates paired rows to the mail's day and
 * fails on a mail-written movement no feed confirmed by its deadline or a re-date conflict;
 * `incoming_wires_settle` books the dollar withdrawals a stored wire pays and fails on a request
 * past its pay day with no wire; `utility_bills_settle` follows every unsettled bill and fails on a
 * conflict or a recent overdue bill (with `alarms: false`, only on a conflict: the hourly poll, where
 * the nightly owns the time-driven alarm); `term_deposits_settle` marks the
 * term deposits through today and closes the ones paid out or matured. Each takes `dry_run` (everything rolled back, the report
 * kept) and answers `inserted`: what it wrote (movements from mail, booked wires, bill rows filed).
 */
export const INGEST_TASKS_API_PATH = "/api/ingest/tasks";

export const INGEST_TASK_NAMES = [
  "cc_payment_mirrors",
  "synthetic_cc_payments_check",
  "synthetic_retiros_check",
  "cc_bank_cupo_check",
  "mortgage_card_match_check",
  "ledger_integrity_check",
  "contribuciones_bills",
  "transfer_notices_settle",
  "incoming_wires_settle",
  "utility_bills_settle",
  "term_deposits_settle",
] as const;
export type IngestTaskName = (typeof INGEST_TASK_NAMES)[number];

export const ingestTaskRequestSchema = z
  .object({
    /** Report what the task would do, change nothing (`cc_bank_cupo_check` ignores it, so dry polls do not call it). */
    dry_run: z.boolean().default(false),
    /** `cc_bank_cupo_check`: judge every bank's latest reading again, against the ledger as it stands (by hand, after a data fix). */
    recheck: z.boolean().default(false),
    /**
     * `cc_bank_cupo_check`: judge again only this bank's latest reading (an issuer slug: the bank the
     * run just read); every other bank's latest reading is judged when it is new, and later only an
     * account balance that differed, which ends if the ledger has come to agree with it. A reading is
     * compared with the ledger as it stood when it was taken: judged again hours later, it meets
     * purchases the bank had not listed yet.
     */
    recheck_issuer: z.string().min(1).optional(),
    /**
     * `utility_bills_settle`: whether a recent overdue bill fails the task (default true). False:
     * only a conflict does — the overdue bill is still in the report. Sent only when false.
     */
    alarms: z.boolean().optional(),
  })
  .strict();

export type IngestTaskRequest = z.input<typeof ingestTaskRequestSchema>;

export const ingestTaskResultSchema = z
  .object({
    task: z.enum(INGEST_TASK_NAMES),
    /** False: the task found something wrong — the run's step fails. */
    ok: z.boolean(),
    /** What the task did, line by line, as the feeder prints it. */
    report: z.array(z.string()),
    /** What a person should look at without the step failing: the run message lists it. */
    notices: z.array(z.string()).optional(),
    /** What the run message keeps and asks nobody to look at (`ingestRunStepSchema.logged`). */
    logged: z.array(z.string()).optional(),
    /** With `ok: false`, why, one line each: the step's problems, listed in the run message. */
    problems: z.array(z.string()).optional(),
    /** What the task wrote (the settle tasks: movements from mail, booked wires, bill rows filed); absent on a dry run. */
    inserted: z.number().int().nonnegative().optional(),
    /**
     * The keyed notices the task judged (`ingestNotices.ts`), for the step to report: left out by a
     * task that judges none, and on a dry run.
     */
    keyed_notices: ingestKeyedNoticesSchema.optional(),
  })
  .strict();

export type IngestTaskResult = z.infer<typeof ingestTaskResultSchema>;

/**
 * Record a card payment entered by hand (paid at a branch, from a dollar account — no receipt
 * mail): `POST /api/ingest/tasks/cc_manual_payment`. The server writes (or adopts) the
 * `pago_tarjeta` transfer and plants the card's credit line until the bank lists the payment.
 */
export const CC_MANUAL_PAYMENT_TASK = "cc_manual_payment";

export const ccManualPaymentRequestSchema = z
  .object({
    from_account_id: z.number().int().positive(),
    card_account_id: z.number().int().positive(),
    amount: z.number().positive(),
    currency: currencyCodeSchema,
    paid_on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    note: z.string().min(1).nullable().optional(),
    /** Adopt this existing `pago_tarjeta` transfer instead of writing one. */
    existing_transfer_movement_id: z.number().int().positive().nullable().optional(),
  })
  .strict();

export type CcManualPaymentRequest = z.infer<typeof ccManualPaymentRequestSchema>;

export const ccManualPaymentResultSchema = z
  .object({
    status: z.enum(["recorded", "already_recorded"]),
    manual_payment_id: z.number().int(),
    transfer_movement_id: z.number().int(),
    card_line: z.enum(["planted", "already_planted", "bank_line_on_file", "fuzzy_twin_on_file"]),
    planted_line_id: z.number().int().nullable(),
    detail: z.string(),
  })
  .strict();

export type CcManualPaymentResult = z.infer<typeof ccManualPaymentResultSchema>;

/**
 * The shipments a carrier reader should read now (`POST /api/ingest/tasks/shipments_to_track`,
 * server `shipments.ts`, docs/deliveries-plan.md §2.3): open shipments with a known carrier, a
 * number and tracking on, each at most once an hour while in transit or due within two days, else
 * once a day; none past its tracking window. The call marks those and resolves their carrier questions;
 * with `dry_run` it answers the same list and writes nothing.
 */
export const SHIPMENTS_TO_TRACK_TASK = "shipments_to_track";

export const shipmentsToTrackRequestSchema = z.object({ dry_run: z.boolean().default(false) }).strict();

export type ShipmentsToTrackRequest = z.input<typeof shipmentsToTrackRequestSchema>;

export const shipmentsToTrackResultSchema = z
  .object({
    shipments: z.array(
      z
        .object({
          shipment_id: z.number().int().positive(),
          /** The reader to ask: the shipment's carrier, or `track17` for a number with none. */
          carrier: z.enum(TRACKING_READERS),
          tracking_ref: z.string().min(1),
          /**
           * For `track17`: the 17TRACK carrier code the mail's printed carrier name maps to
           * (`track17_printed_carriers`), passed when registering; null leaves it to 17TRACK's detection.
           */
          track17_carrier: z.number().int().positive().nullable(),
        })
        .strict()
    ),
  })
  .strict();

export type ShipmentsToTrackResult = z.infer<typeof shipmentsToTrackResultSchema>;

/**
 * The shipments whose carrier and tracking number only the store's own page states
 * (`POST /api/ingest/tasks/shipments_to_look_up`, server `shipments.ts`, docs/deliveries-plan.md D4
 * step 3): Amazon's shipped mails print neither. Open, in transit, no number, tracking on and
 * inside the tracking window; each at most once every two hours. The call marks those; with
 * `dry_run` it answers the same list and writes nothing. A shipment with a number leaves the list:
 * its carrier is read from then on.
 */
export const SHIPMENTS_TO_LOOK_UP_TASK = "shipments_to_look_up";

export const shipmentsToLookUpRequestSchema = z.object({ dry_run: z.boolean().default(false) }).strict();

export type ShipmentsToLookUpRequest = z.input<typeof shipmentsToLookUpRequestSchema>;

export const shipmentsToLookUpResultSchema = z
  .object({
    shipments: z.array(
      z
        .object({
          shipment_id: z.number().int().positive(),
          /** The shipment's ref in its order, which the lookup's answer names it by. */
          shipment_ref: z.string().min(1),
          /** The store's order number, as the store prints it. */
          order_ref: z.string().min(1),
        })
        .strict()
    ),
  })
  .strict();

export type ShipmentsToLookUpResult = z.infer<typeof shipmentsToLookUpResultSchema>;

/**
 * The months a bank's accounts miss a statement for (`POST /api/ingest/tasks/bank_statement_gaps`,
 * server `bankStatementGaps.ts`): what a feeder signed in to that bank may download. Oldest first.
 */
export const BANK_STATEMENT_GAPS_TASK = "bank_statement_gaps";

export const bankStatementGapsRequestSchema = z.object({ issuer: z.enum(["santander"]) }).strict();

export type BankStatementGapsRequest = z.infer<typeof bankStatementGapsRequestSchema>;

export const bankStatementGapsResultSchema = z
  .object({
    accounts: z.array(
      z
        .object({
          /** The account's number as the bank states it, digits only. */
          number: z.string().min(1),
          currency: currencyCodeSchema,
          months: z.array(yearMonthSchema).min(1),
        })
        .strict()
    ),
  })
  .strict();

export type BankStatementGapsResult = z.infer<typeof bankStatementGapsResultSchema>;

/**
 * Up to when a mortgage lender's cuotas are on file (`POST /api/ingest/tasks/mortgage_history_on_file`,
 * server `mortgageLenderReadings.ts`): a portal lists only the last months by itself, so a feeder
 * signed in to it asks what it still has to take. Null: nothing yet, take the whole history.
 */
export const MORTGAGE_HISTORY_ON_FILE_TASK = "mortgage_history_on_file";

export const mortgageHistoryOnFileRequestSchema = z.object({ lender: z.string().regex(/^[a-z][a-z0-9_]*$/) }).strict();

export type MortgageHistoryOnFileRequest = z.infer<typeof mortgageHistoryOnFileRequestSchema>;

export const mortgageHistoryOnFileResultSchema = z.object({ paid_through: z.iso.date().nullable() }).strict();

export type MortgageHistoryOnFileResult = z.infer<typeof mortgageHistoryOnFileResultSchema>;

/**
 * Whether a bank has a deposit certificate (DJ 1890) to give for each year, as far as the app knows
 * (`POST /api/ingest/tasks/deposit_certificate_years`, server `f22/bankInterestCheck.ts`): a feeder signed in
 * to the bank asks for every year but the ones answered `no`.
 */
export const DEPOSIT_CERTIFICATE_YEARS_TASK = "deposit_certificate_years";

const incomeYearSchema = z.number().int().min(1990).max(2200);

export const depositCertificateYearsRequestSchema = z
  .object({ bank: z.string().regex(/^[a-z][a-z0-9_]*$/), years: z.array(incomeYearSchema).min(1) })
  .strict();

export type DepositCertificateYearsRequest = z.infer<typeof depositCertificateYearsRequestSchema>;

export const depositCertificateYearsResultSchema = z
  .object({
    years: z.array(
      z
        .object({
          year: incomeYearSchema,
          /** `yes`: one of its deposits was paid out or renewed that year. `no`: it is proved that none was. */
          paid: z.enum(["yes", "no", "unknown"]),
        })
        .strict()
    ),
  })
  .strict();

export type DepositCertificateYearsResult = z.infer<typeof depositCertificateYearsResultSchema>;

/**
 * Whether the accounts and cards a document can name changed (`POST /api/ingest/tasks/accounts_on_file`,
 * server `accountsOnFile.ts`): a feeder that holds documents of an account not on file sends them again
 * only when this differs from what it was when the server refused them.
 */
export const ACCOUNTS_ON_FILE_TASK = "accounts_on_file";

export const accountsOnFileResultSchema = z.object({ digest: z.string().min(1) }).strict();

export type AccountsOnFileResult = z.infer<typeof accountsOnFileResultSchema>;
