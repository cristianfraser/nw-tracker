/**
 * The conditions an ingest run's report raises and resolves besides the run's own key
 * (`ingest:nightly` / `ingest:hourly` / `ingest:mail`, `dailyRunLog.ts`), docs/everything-attention-plan.md §2.4–2.5:
 *
 * - **`ingest-unit:<poll>:<unit>`**, one per unit of a poll (`DAILY_POLL_UNITS` /
 *   `HOURLY_POLL_UNITS`) with a loud failed or timed-out step. Raised once while not open; for the
 *   hourly poll only where `hourlyFailureBadges` badges the unit's failed steps. Resolved once every
 *   step that failed in the unit's latest failing record has passed since, in any run: the polls share
 *   steps (the inbox pipeline is the mail poll's, the hourly's and the nightly's), so a step's pass in
 *   one says its failure in another is over, unless it judges less there (`stepPassCovers`). A skipped
 *   step is no pass: a unit whose failing step its gate left out stays open until some run passes it.
 * - **`ingest-notice:<family>:<subject>`**: a step's keyed notices (`ingestNotices.ts` in the
 *   contracts). Raised once while not open; resolved when a passing step that judged the family
 *   lists the key no more. One that states its `facts` and was closed by hand is not raised again
 *   until a fact is added (`conditionFacts.ts`).
 * - **`bank-login:<bank>`**, from the report's bank state: a rejected clave or a confirmation step
 *   (Santander's `login_latched`, Lider's `login_rejected` and `hand_check`) raises at once, and a report
 *   whose state shows the latch cleared resolves it. `hand_check` returns with every ended session, so
 *   its phone push goes at most once a Chile day ({@link bankLoginPushes}). A Lider `turnstile` latch (an installation whose
 *   program passes the check) lapses by itself after 20 h: it raises only when the Lider read before
 *   this one failed the same way with no clean read between, and only a clean read resolves it.
 * - A step that failed because the login is latched (`failure: "latched"`, a bank session)
 *   is no loud failure: the `bank-login:` key carries it, so its unit raises nothing; it is still
 *   no pass of its label, so it never covers a unit's open failure.
 *
 * Every function here is called from the non-dry recording of a run only (`completeIngestRun`): a
 * dry run raises and resolves nothing. Nothing reads a message's text: the state is the run rows.
 */
import {
  POLL_UNITS,
  isIngestPollKind,
  INGEST_NOTICE_KEY_PREFIX,
  LIDER_HAND_CHECK_COMMAND,
  ingestNoticeFamilyOfKey,
  ingestNoticeTitle,
  keyedNoticesJudge,
  stepPassCovers,
  type IngestPollKind,
  type IngestRunCompletion,
  type IngestRunUnit,
  type IngestRunKind,
  type LiderLatch,
} from "nw-tracker-contracts";
import { chileDayOf } from "nw-tracker-contracts/formats/dates";
import { hasOpenAppMessage, openAppMessageKeys, raiseConditionOnce, resolveAppMessages } from "./appMessages.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { formatRunStepLines, hourlyFailureBadges, isLoudFailure, type DailyRunStep, type PreviousRun, type RunFailureShape } from "./dailyRunLog.js";
import { acknowledgedConditionKeys } from "./conditionFacts.js";
import { db } from "./db.js";
import { chileDayOfSqliteUtc } from "./sqliteUtc.js";
import { sourceSwitchedOff } from "./sourceSwitches.js";

/** A poll's unit table, by poll. */
export function pollUnitTable(poll: IngestPollKind): Readonly<Record<string, { label: string }>> {
  return POLL_UNITS[poll];
}

/** A poll's name in messages. */
export const POLL_NAMES: Record<IngestPollKind, string> = { nightly: "Sources poll (full)", hourly: "Sources poll", mail: "Mail poll" };

export const INGEST_UNIT_CONDITION_PREFIX = "ingest-unit:";

/** The condition a unit's failed steps report: one per (poll, unit). */
export function ingestUnitConditionKey(poll: IngestPollKind, unit: string): string {
  if (!Object.hasOwn(pollUnitTable(poll), unit)) throw new Error(`ingestUnitConditionKey: ${unit} is no unit of the ${poll} poll`);
  return `${INGEST_UNIT_CONDITION_PREFIX}${poll}:${unit}`;
}

/** The poll and unit a unit condition key names; throws on another key or a unit not in the poll's table. */
export function parseIngestUnitConditionKey(key: string): { poll: IngestPollKind; unit: string } {
  if (!key.startsWith(INGEST_UNIT_CONDITION_PREFIX)) throw new Error(`parseIngestUnitConditionKey: ${key} is no unit condition key`);
  const [poll, unit, ...rest] = key.slice(INGEST_UNIT_CONDITION_PREFIX.length).split(":");
  if (!isIngestPollKind(poll) || unit == null || rest.length > 0) throw new Error(`parseIngestUnitConditionKey: ${key} does not read <poll>:<unit>`);
  ingestUnitConditionKey(poll, unit);
  return { poll, unit };
}

/** The notification title of a failed unit, e.g. «Sources poll (full) unit failed: Santander session». */
export function ingestUnitFailedTitle(poll: IngestPollKind, unitLabel: string): string {
  return `${POLL_NAMES[poll]} unit failed: ${unitLabel}`;
}

/**
 * Raise each failed unit's key (see the module comment). `previous` is the hourly poll before this
 * one (the badge rule reads it); the nightly raises every failed unit whose key is not open.
 */
export function raiseIngestUnitFailures(
  poll: IngestPollKind,
  shape: RunFailureShape,
  opts: { previous?: PreviousRun | null; nowYmd?: string; jobId?: number | null } = {}
): string[] {
  const raised: string[] = [];
  for (const f of shape.unitFailures) {
    const key = ingestUnitConditionKey(poll, f.unit);
    const labels = [...new Set(f.steps.map((s) => s.label))];
    if (poll !== "nightly" && !hourlyFailureBadges(opts.previous ?? null, labels, opts.nowYmd ?? chileCalendarTodayYmd())) continue;
    const body = [...formatRunStepLines(f.steps), "", `Open until each step above passes in a later run (any poll that runs it, or the unit run alone).`].join("\n");
    if (raiseConditionOnce(key, ingestUnitFailedTitle(poll, f.label), body, { jobId: opts.jobId ?? null })) raised.push(key);
  }
  return raised;
}

/** How far back a unit's history is read for its latest failing record. */
const UNIT_HISTORY_ROWS = 2000;

type UnitHistoryRow = { id: number; kind: string; unit: string | null; recorded_at: string; steps_json: string };

/** A recorded non-dry run of a poll that may hold a unit's steps: the poll's own runs and the unit runs of that unit. */
export type UnitHistoryRun = { run_id: number; kind: IngestRunKind; recorded_at: string; steps: DailyRunStep[] };

/** The steps of `unit` in a recorded run: the steps naming it; every step of a unit run of it (an older one names none). */
function stepsOfUnit(row: UnitHistoryRow, unit: string): DailyRunStep[] {
  // json-ok: steps_json is the run report's steps, stored by completeIngestRun
  const steps = JSON.parse(row.steps_json) as DailyRunStep[];
  return row.kind === "unit" ? steps : steps.filter((s) => s.unit === unit);
}

/**
 * The unit's recorded non-dry runs, newest first (the poll's runs and the unit runs of that unit),
 * each with the unit's steps in it — empty for a poll run in which the unit ran no step. At most
 * {@link UNIT_HISTORY_ROWS} rows are read.
 */
export function* unitRunHistory(poll: IngestPollKind, unit: string): Generator<UnitHistoryRun> {
  const rows = db
    .prepare(
      `SELECT id, kind, unit, recorded_at, steps_json FROM ingest_runs
       WHERE recorded_at IS NOT NULL AND steps_json IS NOT NULL AND (dry_run IS NULL OR dry_run = 0)
         AND (kind = ? OR (kind = 'unit' AND poll = ? AND unit = ?))
       ORDER BY recorded_at DESC, id DESC LIMIT ?`
    )
    .iterate(poll, poll, unit, UNIT_HISTORY_ROWS) as IterableIterator<UnitHistoryRow>;
  for (const row of rows) {
    yield { run_id: row.id, kind: row.kind as UnitHistoryRun["kind"], recorded_at: row.recorded_at, steps: stepsOfUnit(row, unit) };
  }
}

/** The unit's latest recorded run with a loud failure, and the labels that failed in it; null when none is on file. */
function latestUnitFailure(poll: IngestPollKind, unit: string): { run: UnitHistoryRun; labels: string[] } | null {
  for (const run of unitRunHistory(poll, unit)) {
    const labels = [...new Set(run.steps.filter(isLoudFailure).map((s) => s.label))];
    if (labels.length > 0) return { run, labels };
  }
  return null;
}

/**
 * Whether the newest record of `label` after `failure`, in any recorded non-dry run whose pass would
 * cover it, is a pass. A run that tried the step twice counts by its last try.
 */
function labelPassedSince(label: string, failedIn: IngestPollKind, failure: UnitHistoryRun): boolean {
  const records = db
    .prepare(
      `SELECT CASE r.kind WHEN 'unit' THEN r.poll ELSE r.kind END AS poll, json_extract(s.value, '$.ok') AS ok
       FROM ingest_runs r JOIN json_each(r.steps_json) s
       WHERE r.recorded_at IS NOT NULL AND r.steps_json IS NOT NULL AND (r.dry_run IS NULL OR r.dry_run = 0)
         AND (r.recorded_at, r.id) > (?, ?) AND json_extract(s.value, '$.label') = ?
       ORDER BY r.recorded_at DESC, r.id DESC, s.key DESC`
    )
    .iterate(failure.recorded_at, failure.run_id, label) as IterableIterator<{ poll: string; ok: number }>;
  for (const r of records) {
    if (isIngestPollKind(r.poll) && stepPassCovers(label, r.poll, failedIn)) return r.ok === 1;
  }
  return false;
}

/**
 * Whether every step that failed in the unit's latest failing record has passed since
 * ({@link labelPassedSince}); null when no failing record is on file. `switchedOff`: steps that count
 * as settled without a pass, because the installation switched their source off.
 */
export function unitFailureCovered(poll: IngestPollKind, unit: string, switchedOff: ReadonlySet<string> = new Set()): boolean | null {
  const failure = latestUnitFailure(poll, unit);
  if (failure == null) return null;
  return failure.labels.every((label) => switchedOff.has(label) || labelPassedSince(label, poll, failure.run));
}

/**
 * Resolve every open unit key, of any poll, whose failure a run has passed since. Called after each
 * recorded run and unit run. A key of a unit no table has any more is left alone: nothing runs it.
 */
export function resolveCoveredIngestUnits(): string[] {
  const resolved: string[] = [];
  for (const key of openAppMessageKeys(INGEST_UNIT_CONDITION_PREFIX)) {
    const [poll = "", unit = ""] = key.slice(INGEST_UNIT_CONDITION_PREFIX.length).split(":");
    if (!isIngestPollKind(poll) || !Object.hasOwn(pollUnitTable(poll), unit) || unitFailureCovered(poll, unit) !== true) continue;
    resolveAppMessages(key);
    resolved.push(key);
  }
  return resolved;
}

/**
 * Resolve the open key of each unit whose failed steps the run left out because their source is
 * switched off (a skip naming its `source`): such a step will not run again, so no pass would ever
 * end its failure. A failed step that is neither passed since nor switched off keeps the key open.
 */
export function resolveSwitchedOffIngestUnits(poll: IngestPollKind, units: readonly Pick<IngestRunUnit, "id" | "skipped">[]): string[] {
  const resolved: string[] = [];
  for (const unit of units) {
    const off = new Set((unit.skipped ?? []).filter((s) => s.source !== undefined).map((s) => s.label));
    if (off.size === 0 || !Object.hasOwn(pollUnitTable(poll), unit.id)) continue;
    const key = ingestUnitConditionKey(poll, unit.id);
    if (!hasOpenAppMessage(key) || unitFailureCovered(poll, unit.id, off) === false) continue;
    resolveAppMessages(key);
    resolved.push(key);
  }
  return resolved;
}

/**
 * Raise and resolve the run's keyed notices: each listed key not open is raised (one notification,
 * its text the body); each open key of a family a passing step judged that no step of the run lists
 * is resolved.
 */
export function settleKeyedNotices(steps: readonly DailyRunStep[], opts: { jobId?: number | null } = {}): { raised: string[]; resolved: string[] } {
  const listed = new Set<string>();
  const raised: string[] = [];
  for (const s of steps) {
    for (const n of s.keyed_notices?.notices ?? []) {
      listed.add(n.key);
      const family = ingestNoticeFamilyOfKey(n.key);
      if (family == null) throw new Error(`step «${s.label}» lists ${n.key}, not an ingest-notice key`);
      const body = `${n.text}\n\nStep: ${s.label}. Open until a run of the step no longer reports it.${n.facts ? " Closed by hand, it comes back only when something is added to it." : ""}`;
      if (raiseConditionOnce(n.key, ingestNoticeTitle(family), body, { jobId: opts.jobId ?? null, facts: n.facts, factsPartial: !s.ok })) raised.push(n.key);
    }
  }
  const judgments = steps.filter((s) => s.ok).flatMap((s) => (s.keyed_notices ? [s.keyed_notices] : []));
  const resolved: string[] = [];
  for (const key of new Set([...openAppMessageKeys(INGEST_NOTICE_KEY_PREFIX), ...acknowledgedConditionKeys(INGEST_NOTICE_KEY_PREFIX)])) {
    if (listed.has(key) || !judgments.some((k) => keyedNoticesJudge(k, key))) continue;
    if (resolveAppMessages(key) > 0) resolved.push(key);
  }
  return { raised, resolved };
}

/** The banks whose login latch is a condition. */
export const BANK_LOGIN_BANKS = ["santander", "lider"] as const;
export type BankLoginBank = (typeof BANK_LOGIN_BANKS)[number];

const BANK_NAMES: Record<BankLoginBank, string> = { santander: "Santander", lider: "Lider BCI" };

/** The condition a bank's latched login reports. */
export function bankLoginConditionKey(bank: BankLoginBank): string {
  return `bank-login:${bank}`;
}

/** The notification title of a bank's latched login. */
export function bankLoginTitle(bank: BankLoginBank): string {
  return `Bank login latched: ${BANK_NAMES[bank]}`;
}

/**
 * Whether raising the bank's login condition at `now` pushes to the phone. A site that waits for a
 * person asks again at every ended session, so that latch pushes once a Chile day: only while none of
 * the day's notifications of the key was written by a run that reported the same latch. One about
 * another latch (a rejected clave) silences nothing.
 */
export function bankLoginPushes(bank: BankLoginBank, latch: LiderLatch | null, now: Date = new Date()): boolean {
  if (latch !== "hand_check") return true;
  const newest = db
    .prepare(
      `SELECT m.created_at FROM app_messages m JOIN ingest_runs r ON r.job_id = m.job_id
       WHERE m.kind = 'notification' AND m.condition_key = ? AND json_extract(r.lider_state_json, '$.latched') = ?
       ORDER BY m.created_at DESC, m.id DESC LIMIT 1`
    )
    .get(bankLoginConditionKey(bank), latch) as { created_at: string } | undefined;
  return newest === undefined || chileDayOfSqliteUtc(newest.created_at) !== chileDayOf(now);
}

function raiseBankLogin(bank: BankLoginBank, body: string, jobId: number | null, latch: LiderLatch | null = null): boolean {
  return raiseConditionOnce(bankLoginConditionKey(bank), bankLoginTitle(bank), body, { jobId, push: bankLoginPushes(bank, latch) });
}

const SANTANDER_LATCH_BODY = {
  credentials:
    "The bank rejected the stored clave, so logins are latched off. Log in by hand to confirm the current clave and store it in the Keychain; the latch clears itself on the next run.",
  challenge:
    "The bank asked to confirm the login (a push or a code), which an unattended run cannot answer, so logins are latched off. Run the Santander fetch by hand with --force while at hand: it waits 3 minutes for you to approve it in the bank's app.",
  unknown: "Logins are latched off after a rejected clave or a confirmation step (see the run log).",
} as const;

const LIDER_LATCH_BODY: Record<Exclude<LiderLatch, "turnstile">, string> = {
  login_rejected: "Lider BCI rejected the stored clave, so logins are latched off until the Keychain item is updated.",
  hand_check:
    "Lider BCI's site needs a person: the saved session ended, or the site shows its «verify you are human» check, which the app leaves to you. " +
    `At the screen of the computer that runs the fetches, run: ${LIDER_HAND_CHECK_COMMAND}. Pass the check in the window that opens; the app signs in and reads the card. The site is not read until then.`,
};

const LIDER_TURNSTILE_BODY =
  "Cloudflare's Turnstile check failed on two Lider BCI reads in a row, with no clean read between. The latch clears itself after 20 h; a run by hand retries past it.";

/** The outcome of the last Lider read that says anything of the check, before run `runId`. */
function liderCheckBefore(runId: number, finishedAt: string): "turnstile" | "ok" | null {
  const row = db
    .prepare(
      `SELECT lider_outcome FROM ingest_runs
       WHERE id <> ? AND finished_at <= ? AND lider_outcome IN ('turnstile', 'ok') AND (dry_run IS NULL OR dry_run = 0)
       ORDER BY finished_at DESC, id DESC LIMIT 1`
    )
    .get(runId, finishedAt) as { lider_outcome: "turnstile" | "ok" } | undefined;
  return row?.lider_outcome ?? null;
}

/** The latch the newest latched Lider state before run `runId` reported: what an open condition is about. */
function liderLatchBefore(runId: number, finishedAt: string): LiderLatch | null {
  const row = db
    .prepare(
      `SELECT json_extract(lider_state_json, '$.latched') AS latched FROM ingest_runs
       WHERE id <> ? AND finished_at <= ? AND (dry_run IS NULL OR dry_run = 0) AND json_extract(lider_state_json, '$.latched') IS NOT NULL
       ORDER BY finished_at DESC, id DESC LIMIT 1`
    )
    .get(runId, finishedAt) as { latched: LiderLatch } | undefined;
  return row?.latched ?? null;
}

/**
 * The bank-login conditions from a non-dry run's report (`completion`, recorded as run `runId`).
 * A report without a bank's state (an older feeder, no Lider state) leaves that bank alone.
 */
export function settleBankLogins(runId: number, completion: Pick<IngestRunCompletion, "santander_state" | "lider_state" | "lider" | "finished_at">, jobId: number | null = null): void {
  // A bank the installation switched off is not signed in to: its latch is nobody's to clear.
  for (const bank of BANK_LOGIN_BANKS) if (sourceSwitchedOff(bank)) resolveAppMessages(bankLoginConditionKey(bank));
  const santander = completion.santander_state;
  if (!sourceSwitchedOff("santander")) {
    if (santander.login_latched) raiseBankLogin("santander", SANTANDER_LATCH_BODY[santander.login_latch ?? "unknown"], jobId);
    else resolveAppMessages(bankLoginConditionKey("santander"));
  }

  const lider = completion.lider_state;
  if (lider == null || sourceSwitchedOff("lider")) return;
  if (lider.latched === "turnstile") {
    if (completion.lider?.outcome === "turnstile" && liderCheckBefore(runId, completion.finished_at) === "turnstile") raiseBankLogin("lider", LIDER_TURNSTILE_BODY, jobId);
  } else if (lider.latched) {
    raiseBankLogin("lider", LIDER_LATCH_BODY[lider.latched], jobId, lider.latched);
  } else if (completion.lider?.outcome === "ok" || liderLatchBefore(runId, completion.finished_at) !== "turnstile") {
    resolveAppMessages(bankLoginConditionKey("lider"));
  }
}
