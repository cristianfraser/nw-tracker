import type { IngestRunStage } from "../runs.js";
import type { CardAccountsJoin } from "../requests/creditCard.js";
import type { BrokerFundNameQuestionDto } from "./brokerFundNames.js";
import type { CardUnverifiedStatementDto } from "./creditCard.js";
import type { StateBonusQuestionDto } from "./stateBonus.js";
import type { ConditionFindingDto, ConditionTriageState } from "./conditionFindings.js";
import type { CONDITION_TRIAGE_OUTCOMES, TriageVerdict } from "../requests/conditionFindings.js";

export type SyncSourceId =
  | "afp_uno"
  | "afc_cic"
  | "fintual"
  | "fintual_official_serie"
  | "fintual_rn_composition"
  | "cmf_rn_portfolio"
  | "sbif_usd"
  | "sbif_eur"
  | "sbif_uf"
  | "sbif_utm"
  | "sbif_ipc"
  | "sbif_ipc_food"
  | "sii_uf"
  | "sii_utm"
  | "sii_ipc"
  | "sii_observado"
  | "stocks_nyse"
  // One per server `MARKET_EOD_SOURCES` entry (`syncSourceIds.ts`).
  | "stocks_santiago"
  | "stocks_london"
  | "stocks_seoul"
  | "stocks_tokyo"
  | "stocks_hong_kong"
  | "yahoo_fx_usd"
  | "fx_pairs"
  | "crypto_eod";

export type SyncSourceDisplayStatus = "ok" | "stale" | "disabled";

export type SyncSourceDayKind = "open" | "weekend" | "holiday";

export interface SyncSourceWallTime {
  ymd: string;
  hour: number;
  minute: number;
  /** IANA zone of the wall time: Chile's, or the market's own for an end-of-day source. */
  timeZone: string;
}

/** A stale source that holds everything its publisher has: the publisher is the one behind. */
export interface SyncPublisherLag {
  expected_ymd: string;
  /** Null: the publisher has confirmed no day yet (the NYSE close before its first settled bar). */
  published_ymd: string | null;
  last_checked_at: string;
}

export interface SyncSourceStatusRow {
  source: SyncSourceId;
  status: SyncSourceDisplayStatus;
  stale: boolean;
  publisher_lag: SyncPublisherLag | null;
  next_sync: SyncSourceWallTime | null;
  next_sync_imminent: boolean;
  today_day_kind: SyncSourceDayKind;
}

export interface SyncSchedulerStatus {
  enabled: boolean;
  interval_ms: number;
  in_flight: boolean;
  next_check_at: string | null;
}

export type ImportSyncDocumentKind =
  | "checking_cartola"
  | "cuenta_vista_cartola"
  | "cc_statement";

/** A card statement column's currency (a lowercase code): one column per currency the card's statements are in. */
export type CcStatementCoverageCurrency = string;

export interface ImportSyncDocumentAccount {
  account_id: number;
  label: string;
  document_kind: ImportSyncDocumentKind;
  /**
   * The column's statement currency: set on every column of a card with statements in several
   * currencies, and on a card's one column when it is not in pesos; a peso-only card's column has none.
   */
  cc_statement_currency?: CcStatementCoverageCurrency;
}

/**
 * What a month's cell shows (server-decided); `before_first` = before the column's first document,
 * `after_last` = after the last document of a column that ends there (a retired card's CLP or USD
 * column, each at its own), `not_due` = the month in progress with no document yet. None counts in
 * a year's figures; `before_first` and `after_last` are drawn empty.
 */
export type ImportSyncDocumentCellState =
  | "imported"
  | "imported_no_file"
  | "no_movements"
  | "file_not_imported"
  | "missing"
  | "not_due"
  | "before_first"
  | "after_last";

/** How the page shows a document: the browser's PDF viewer, or a table of the workbook's rows. */
export type ImportSyncDocumentPreviewKind = "pdf" | "sheet";

/** A month's source file on the server's disk, as the page opens it (server-built links). */
export type ImportSyncDocumentRef = {
  /** The file's name on disk (no folder). */
  file_name: string;
  /** The file itself, `Content-Disposition: inline` (a PDF shows in the browser). */
  view_href: string;
  /** The same file as an attachment. */
  download_href: string;
} & (
  | { preview_kind: "pdf"; sheet_href: null }
  /** `sheet_href`: `GET` → `ImportSyncSheetPreviewResponse`. */
  | { preview_kind: "sheet"; sheet_href: string }
);

/**
 * `GET /api/import-sync/documents/:accountId/:month/sheet` — a workbook's cells, every sheet
 * (hidden ones too), at least one. A text cell is its text; a number cell is the raw number (the
 * page formats it with the user's separators); a date cell is `YYYY-MM-DD` (`YYYY-MM-DD HH:MM`
 * when it carries a time, `HH:MM` alone for a time of day); an empty cell is "". A merged range shows in its top-left cell only.
 * Rows may differ in length.
 */
export interface ImportSyncSheetPreviewResponse {
  file_name: string;
  sheets: { name: string; rows: (string | number)[][] }[];
}

export interface ImportSyncDocumentCell {
  imported: boolean;
  /** The month's source PDF/XLSX when it is on the server's disk. */
  document: ImportSyncDocumentRef | null;
  /** PDF text includes `** CARTOLA SIN MOVIMIENTOS **`. */
  file_sin_movimientos?: boolean;
  state: ImportSyncDocumentCellState;
  /** A missing month inside a history gap: its index into the payload's `history_gaps`. */
  history_gap?: number;
}

/**
 * Months of a column with no statement between two that are on file (server `bankHistoryGaps.ts`,
 * `cards/cardStatementGaps.ts`): the statements of `first_missing_month` through `last_missing_month`
 * would fill it. A bank printed `balance_before` at the close before it and `balance_after` at
 * the opening after it; `net` is their difference, in `currency`. A card's gap carries none of the three.
 */
export interface ImportSyncDocumentHistoryGap {
  /** Index into `accounts`. */
  column: number;
  first_missing_month: string;
  last_missing_month: string;
  from_day: string;
  to_day: string;
  balance_before?: number;
  balance_after?: number;
  net?: number;
  currency: string;
}

/** One year of the matrix: its months and, per column, the months counted and imported. */
export interface ImportSyncDocumentYear {
  year: number;
  /** Indexes into `months` / `cells` of this year's months, newest first. */
  month_indexes: number[];
  /**
   * Per column of `accounts`; null = the column has no document by this year, or (a column that
   * ends at its last document) none from this year on. `counted` 0 = its only month this year is
   * the one in progress.
   */
  columns: ({ counted: number; imported: number } | null)[];
  /** Columns with a counted month this year, and those with every counted month imported. */
  columns_counted: number;
  columns_complete: number;
  /** The columns short of a month this year, in column order. */
  incomplete_columns: number[];
}

/** `GET /api/import-sync/document-coverage` */
export interface ImportSyncDocumentCoverageResponse {
  months: string[];
  accounts: ImportSyncDocumentAccount[];
  cells: ImportSyncDocumentCell[][];
  /** The matrix by year, newest first. */
  years: ImportSyncDocumentYear[];
  /** The open history gaps of the cartola columns, oldest first per column. */
  history_gaps: ImportSyncDocumentHistoryGap[];
}

export interface ExpenseGenericUniqueMerchantRow {
  id: number;
  merchant_key: string;
  sort_order: number;
}

/** `GET /api/import-sync/generic-unique-merchants` */
export interface GenericUniqueMerchantsResponse {
  merchants: ExpenseGenericUniqueMerchantRow[];
}

/** `POST|PATCH /api/import-sync/generic-unique-merchants` */
export interface GenericUniqueMerchantMutationResponse {
  row: ExpenseGenericUniqueMerchantRow;
}

/** `GET /api/sync/status` */
export interface SyncStatusResponse {
  chile: { ymd: string; hour: number; minute: number; monthKey: string };
  stale: SyncSourceId[];
  /**
   * The sources whose accounts the dashboard dims: our own staleness always, a publisher's lag
   * only from 18:00 Chile (the cuota is overdue) until it lands.
   */
  stale_dimming: SyncSourceId[];
  sources: SyncSourceStatusRow[];
  scheduler: SyncSchedulerStatus;
  /** ISO-ish timestamp from latest sync log row (`app_messages`, kind=log). */
  last_sync_at: string | null;
}

export type IngestPollKind = "nightly" | "hourly" | "mail";
/** A poll, or `unit`: one unit of a poll run alone by hand (`poll` and `unit` of the summary name it). */
export type IngestRunKind = IngestPollKind | "unit";

export type IngestRunStatus = "requested" | "done" | "failed" | "lost" | "skipped" | "not_started";

export interface IngestRunSummary {
  id: number;
  kind: IngestRunKind;
  /** A `unit` run: the poll it belongs to and the unit it ran; null for a poll run. */
  poll: IngestPollKind | null;
  unit: string | null;
  status: IngestRunStatus;
  reason: string;
  requested_at: string | null;
  finished_at: string | null;
  failed_steps: number | null;
  error: string | null;
}

/**
 * A unit's state in the pipeline view: `blocked` = a unit it waits for failed, so it never started;
 * `skipped` = it ran no step and its gates said why (`skipped` on the unit); `idle` = it ran no step
 * and named no skip (nothing to do, or a run from before skip reasons); while the run is in flight,
 * `pending` = it has not started and `running` = it started and has not settled (a unit that
 * settled shows its outcome). `quiet` = it ran, passed, and every step counted zero («nothing new»).
 */
export type IngestRunPipelineUnitStatus = "ok" | "quiet" | "failed" | "timed_out" | "blocked" | "skipped" | "idle" | "pending" | "running";

/** A step a unit's gate left out, and why (stored English, shown as stored). */
export interface IngestRunPipelineSkip {
  label: string;
  reason: string;
}

/** One step of a run as its report lists it (labels stored English, like the run message). */
export interface IngestRunPipelineStep {
  label: string;
  ok: boolean;
  timed_out: boolean;
  /** Null when the runner did not measure it (a line standing for a run without steps). */
  seconds: number | null;
  problems: string[];
  notices: string[];
  /** What the step staged or wrote, when it counted; null when it reports no count. */
  found: number | null;
  /** Why an import found nothing to import («no staged receipts»); null otherwise. */
  nothing: string | null;
  /** A mail step making its first read of an inbox: the months of history read so far, of all; null otherwise. */
  first_read: { done: number; total: number } | null;
}

export interface IngestRunPipelineUnit {
  id: string;
  /** Stored English, like the step labels. */
  label: string;
  stage: IngestRunStage;
  /** The units it waits for, as the poll declared them. */
  after: string[];
  status: IngestRunPipelineUnitStatus;
  /** Its steps' seconds added up; null when it ran none. */
  seconds: number | null;
  steps: IngestRunPipelineStep[];
  /** The steps its gates left out, and why (after its steps in the detail list; never counted as steps). */
  skipped: IngestRunPipelineSkip[];
  /** The first failed step's label, for the unit's sub line. */
  failed_step: string | null;
  notice_count: number;
  /** The units it waits for that failed or were blocked, when it is blocked (declared order). */
  blocked_by: string[];
  /** The step it runs now, while the run is in flight; null otherwise. */
  running_step: { label: string; started_at: string } | null;
}

/** A column of the pipeline: the stage's units in declared order and how many went wrong. */
export interface IngestRunPipelineStage {
  stage: IngestRunStage;
  unit_ids: string[];
  /** Units failed, timed out or blocked. */
  bad: number;
}

/** A dependency drawn between two units: the declared waits less those another path implies. */
export interface IngestRunPipelineEdge {
  from: string;
  to: string;
  /** `from` failed or was blocked, and `to` never started because of it. */
  blocked: boolean;
}

/**
 * A line the run view lists above the graph: each failed or timed-out step's problems and each
 * step's notices in declared order, then ONE line for every unit that did not start. `lines` holds
 * every stored line (the view clips).
 */
export interface IngestRunPipelineAnnotation {
  kind: "error" | "timed_out" | "notice" | "blocked";
  /** The step's unit, or the first unit that did not start; null for a step outside the units (the runner's crash line). */
  unit_id: string | null;
  step_label: string | null;
  lines: string[];
  /** `blocked`: every unit that did not start, declared order; else empty. */
  blocked_units: string[];
  /** `blocked`: the units that failed and held them, declared order; else empty. */
  blocked_by: string[];
}

/**
 * `GET /api/import-sync/ingest-runs/:id/pipeline`: one run laid out for the Activity page.
 * `layout: "pipeline"` for a run that reported its shape (stages, units, edges); `"steps"` for one
 * before the run shape, a lost run or a run in flight (only `steps`). `loose_steps` are steps that
 * belong to no unit (the runner's crash line), listed after the graph.
 */
export interface IngestRunPipelineResponse {
  run: IngestRunSummary & { started_at: string | null; seconds: number | null; dry_run: boolean };
  layout: "pipeline" | "steps";
  counts: Record<IngestRunPipelineUnitStatus, number>;
  stages: IngestRunPipelineStage[];
  units: IngestRunPipelineUnit[];
  edges: IngestRunPipelineEdge[];
  /** Layout `steps`: every step; layout `pipeline`: the steps outside the units. */
  steps: IngestRunPipelineStep[];
  annotations: IngestRunPipelineAnnotation[];
}

/** What a unit or step did in one run: when, whether it passed and how long it took. */
export interface IngestCatalogOccurrence {
  run_id: number;
  at: string;
  ok: boolean;
  seconds: number | null;
}

/** One step (atom) of a unit, as the stored runs name it, with its latest run and latest pass. */
export interface IngestCatalogStep {
  label: string;
  last: IngestCatalogOccurrence | null;
  last_ok: IngestCatalogOccurrence | null;
}

/** One unit of a poll: the declared table's entry plus what the stored runs say of it. */
export interface IngestCatalogUnit {
  id: string;
  label: string;
  stage: string;
  after: string[];
  last: IngestCatalogOccurrence | null;
  last_ok: IngestCatalogOccurrence | null;
  steps: IngestCatalogStep[];
}

/** `GET /api/import-sync/ingest-catalog`: both polls' units with their last run and last success. */
export interface IngestCatalogResponse {
  polls: { kind: IngestPollKind; units: IngestCatalogUnit[] }[];
}

/** `GET /api/import-sync/ingest-runs`: the run in flight, the latest run of each kind and its next slot. */
export interface IngestRunsStatusResponse {
  scheduler_enabled: boolean;
  in_flight: IngestRunSummary | null;
  kinds: { kind: IngestPollKind; latest: IngestRunSummary | null; next_slot_at: string }[];
}

/** Why a queued job waits (server-decided; the page words it). */
export type JobWaitView =
  | { code: "not_before"; at: string }
  | { code: "resource"; resource: string; held_by: { id: number; kind_slug: string } }
  | { code: "exclusive"; held_by: { id: number; kind_slug: string } }
  | { code: "draining"; for_job: { id: number; kind_slug: string } }
  | { code: "busy"; held_by: { id: number; kind_slug: string } }
  | { code: "after"; job: { id: number; kind_slug: string } };

/** One lane of a line's linked rail (docs/history/activity-timeline-plan.md §3): where a bracket starts, holds a member, ends, or passes a line it spans. */
export interface ActivityRailCell {
  shape: "start" | "tap" | "end" | "pass";
  /** `run` while a member of the bracket runs, `wait` while one is queued, `done` once all finished. */
  tone: "run" | "wait" | "done";
}

/** A line's lanes, left to right; null where no bracket spans the line. Empty when the list has no link. */
export type ActivityRail = (ActivityRailCell | null)[];

export type JobStatus = "queued" | "running" | "done" | "failed" | "cancelled" | "superseded" | "lost";

/** One job of the queue, as the Activity page shows it. */
export type JobStepView = {
  name: string;
  state: "pending" | "running" | "passed" | "failed" | "stopped";
  /** A passed step's duration. */
  seconds: number | null;
  /** How long the running step has run at the time of the answer; null for any other, or when its start is not on file. */
  elapsed_seconds: number | null;
  /** What the running step usually takes (the median of the kind's latest good jobs); null for any other, or with too few of them. */
  usual_seconds: number | null;
};

/** One condition a finished `condition.triage` job took up: what became of it, and the finding it stored. */
export interface JobTriageConditionView {
  key: string;
  outcome: (typeof CONDITION_TRIAGE_OUTCOMES)[number];
  /** The worker's one line on it (`rules: no coded rule fits`). */
  detail: string | null;
  /** The finding this job stored for the condition; null when it stored none. */
  finding: { id: number; verdict: TriageVerdict; summary: string } | null;
}

export interface JobView {
  id: number;
  kind_slug: string;
  status: JobStatus;
  reason: string;
  enqueued_by: string;
  resources: string[];
  worker: string | null;
  created_at: string;
  not_before: string | null;
  started_at: string | null;
  finished_at: string | null;
  heartbeat_at: string | null;
  lease_expires_at: string | null;
  /** What the worker last said it is doing (the test gate's step), while running. */
  progress: string | null;
  error: string | null;
  waiting: JobWaitView | null;
  /** What the job is about, when its kind has a subject: the commit (7 characters) of a test gate or deploy, the label of a unit run's unit. */
  subject: string | null;
  /** Present on a unit run whose unit this version does not know (a newer version queued it): `subject` is then its stored id. */
  unit_unknown?: true;
  /**
   * The job's steps as its worker last reported them (the test gate's checks), in order; null for a
   * job that reports none. A step still running when the job ended is `stopped`.
   */
  steps: JobStepView[] | null;
  /**
   * How far the job got, for its line's «5/11»: with `steps`, those done (passed or failed) of all;
   * for an ingest run in flight, its units settled of those planned. Null otherwise.
   */
  step_count: { done: number; total: number } | null;
  ingest_run: { id: number; status: string; failed_steps: number | null } | null;
  /** The messages this job caused (`AppMessageDto.job_id`), oldest first. */
  messages: AppMessageDto[];
  /** A finished condition triage job's conditions, in the order it took them up; null for other kinds and before it reported. */
  triage: JobTriageConditionView[] | null;
  /** How many of `messages` are notifications, and how many of those report a condition still open. */
  notification_count: number;
  open_notification_count: number;
  can_cancel: boolean;
  can_retry: boolean;
}

/** `GET /api/import-sync/jobs`: the job queue (docs/job-queue-plan.md). */
export interface JobQueueResponse {
  scheduler_enabled: boolean;
  running: JobView[];
  queued: JobView[];
  recent: JobView[];
  /** How many of `recent` the page shows before «Show more…». */
  recent_shown: number;
  /** Every listed job's id in the order the page draws them: arrival order, newest first, whatever the state. */
  order: number[];
  /** The page's «Now»: running jobs, then queued ones, each in arrival order, oldest first. */
  now: number[];
  /** «Now»'s linked rail: how many lanes, and each line's cells (by job id; every id of `now`). */
  now_rail: { lanes: number; rails: Record<number, ActivityRail> };
  /** The page's «Latest»: the finished jobs of `recent` by Chile day, newest first. */
  recent_days: { day: string; ids: number[] }[];
  /**
   * «Latest»'s linked rail, drawn within each day (a deploy and the test gate it came from): each
   * line's cells by job id (every id of `recent_days`). `lanes` is the page's, the same as
   * `now_rail.lanes`, so the dots of both parts line up.
   */
  recent_rail: { lanes: number; rails: Record<number, ActivityRail> };
}

/** One line of the dashboard's activity feed (`GET /api/activity/feed`). */
export type ActivityFeedLine =
  | {
      kind: "condition";
      /** The newest open condition. */
      key: string;
      title: string;
      since: string;
      /** How many other conditions are open. */
      more: number;
      rail: ActivityRail;
    }
  | {
      kind: "job";
      job_id: number;
      kind_slug: string;
      status: JobStatus;
      subject: string | null;
      /** As `JobView.unit_unknown`. */
      unit_unknown?: true;
      /** The gate's step, while it runs. */
      progress: string | null;
      waiting: JobWaitView | null;
      /** When it finished; a running job when it started, a queued one when it arrived. */
      at: string;
      failed_steps: number | null;
      /** A running job's progress count (`JobView.step_count`): the gate's checks, a poll's units. */
      step_count: { done: number; total: number } | null;
      rail: ActivityRail;
    };

/**
 * `GET /api/activity/feed`: the dashboard's activity lines, at most five — the newest open condition
 * (with how many others are open), then the running jobs, the queued ones and the latest finished —
 * with the linked rail drawn on the lines it shows (docs/history/activity-timeline-plan.md §4).
 */
export interface ActivityFeedResponse {
  lines: ActivityFeedLine[];
  lanes: number;
  open_count: number;
  running: number;
  queued: number;
  /**
   * This installation schedules its ingest runs and its first full sources poll has not reported
   * yet: accounts and figures are still to come, so an empty page is not an error.
   */
  first_import: boolean;
  /**
   * Months of mail history read so far, over the mail steps still making their first read, which
   * takes several runs on a large mailbox; null once none is.
   */
  mail_first_read: { done: number; total: number } | null;
}

export type AppMessageKind = "notification" | "log";

/** One row of `GET /api/messages` (`app_messages`). Timestamps are UTC, `YYYY-MM-DD HH:MM:SS`. */
export interface AppMessageDto {
  id: number;
  kind: AppMessageKind;
  created_at: string;
  read_at: string | null;
  title: string;
  body: string;
  /** The recurring condition a notification reports (e.g. `ingest:nightly`); null for a one-shot finding. */
  condition_key: string | null;
  /** When a later success ended the condition; null while it is open (and always for keyless rows). */
  resolved_at: string | null;
  /** The queue job that caused it (`JobView.id`; its run report, what its documents and tasks found); null for none. */
  job_id: number | null;
}

/**
 * `GET /api/messages?job=`: `any` (default) lists every message; `none` leaves out the ones attached
 * to a job, which the job queue lists under their job (`JobView.messages`).
 */
export const APP_MESSAGES_JOB_FILTERS = ["any", "none"] as const;
export type AppMessagesJobFilter = (typeof APP_MESSAGES_JOB_FILTERS)[number];

/** `GET /api/messages?kind=`: one kind, or `any` (default) for both: the newest of each kind, merged. */
export const APP_MESSAGES_KIND_FILTERS = ["notification", "log", "any"] as const;
export type AppMessagesKindFilter = (typeof APP_MESSAGES_KIND_FILTERS)[number];

/** `GET /api/messages?kind=&job=`, newest first. */
export interface AppMessagesResponse {
  messages: AppMessageDto[];
}

/** One condition still open, as «Needs attention» lists it: once, however often it was reported. */
export interface AppMessageOpenCondition {
  /** Its open notification. */
  message: AppMessageDto;
  /** How often it was raised while open. */
  open_count: number;
  /** When it was first raised (UTC, `YYYY-MM-DD HH:MM:SS`). */
  since: string;
  /** The newest triage finding of this episode, or null (docs/condition-triage-plan.md §3.4). */
  finding: ConditionFindingDto | null;
  /** The condition is one the triage investigates (its family's tier is not `none`, and the triage is on): «Investigate now» and the reply box apply. */
  triageable: boolean;
  /** Whether a triage job for this condition waits or runs. */
  triage: ConditionTriageState;
  /** What the condition asks, when it asks which ticker a broker's company name is (absent otherwise). */
  fund_name_question?: BrokerFundNameQuestionDto;
  /** The two cards the condition asks about, when it asks whether their two accounts are one card (absent otherwise). */
  card_split_question?: CardAccountSplitQuestionDto;
  /** The deposit the condition asks about, when it asks whether it is the State's bonus (absent otherwise). */
  state_bonus_question?: StateBonusQuestionDto;
  /** The card statements an unverified-statement notice is about, accepted ones included (absent otherwise). */
  unverified_statements?: CardUnverifiedStatementDto[];
}

/** A condition a person closed («I know») that its raiser still finds true, and what it is made of now (`conditionFacts.ts`). */
export interface AppMessageAcknowledgedCondition {
  condition_key: string;
  title: string;
  /** When it was closed (UTC, `YYYY-MM-DD HH:MM:SS`). */
  acknowledged_at: string;
  facts: string[];
  /** As in {@link AppMessageOpenCondition}: closed by hand, the question still waits for its answer. */
  card_split_question?: CardAccountSplitQuestionDto;
  state_bonus_question?: StateBonusQuestionDto;
}

/** Is card `newer_last4` the one that replaced `older_last4`? (`POST /api/credit-cards/join` says yes.) */
export type CardAccountSplitQuestionDto = CardAccountsJoin;

/**
 * `GET /api/messages/attention`: what needs the user's attention, newest first in each block.
 * `open` = each condition still open (a `condition_key` with an unresolved notification), once,
 * read or not; `unread` = every one-shot finding (a notification with no `condition_key`) not yet
 * read. `has_unread` = whether any notification listed here (any open one of a listed condition,
 * not only its newest) is unread — what the badge counts. Marking read clears `unread` and
 * `has_unread`; `open` empties only as its conditions end, or are resolved by hand
 * (`POST /api/messages/resolve`). `acknowledged` = closed by hand and still true: listed so it stays
 * findable, never counted nor unread.
 */
export interface AppMessagesAttentionResponse {
  open: AppMessageOpenCondition[];
  unread: AppMessageDto[];
  has_unread: boolean;
  acknowledged: AppMessageAcknowledgedCondition[];
}

/** `POST /api/messages/resolve`: how many open notifications of the condition were resolved (≥ 1). */
export interface AppMessagesResolveResponse {
  resolved: number;
}
