/**
 * The conditions an ingest run's report raises and resolves besides the run's own key
 * (`ingest:nightly` / `ingest:hourly` / `ingest:mail`, `dailyRunLog.ts`), docs/everything-attention-plan.md §2.4–2.5:
 *
 * - **`ingest-unit:<poll>:<unit>`**, one per unit of a poll (`DAILY_POLL_UNITS` /
 *   `HOURLY_POLL_UNITS`) with a loud failed or timed-out step. Raised once while not open; for the
 *   hourly poll only where `hourlyFailureBadges` badges the unit's failed steps. Resolved by a later
 *   non-dry run of that unit — a poll or a unit run — in which the unit ran steps, none failed, and
 *   every step that failed in the unit's latest failing record has passed since (a skipped step is
 *   no pass: a unit whose failing step was left out by its gate stays open).
 * - **`ingest-notice:<family>:<subject>`**: a step's keyed notices (`ingestNotices.ts` in the
 *   contracts). Raised once while not open; resolved when a passing step that judged the family
 *   lists the key no more.
 * - **`bank-login:<bank>`**, from the report's bank state: a rejected clave or a confirmation step
 *   (Santander's `login_latched`, Lider's `login_rejected`) raises at once; a Lider Turnstile latch
 *   only when this run's fetch failed Turnstile and the Lider read before it did too, with no clean
 *   read between. Santander's is resolved by a report whose state shows the latch cleared; Lider's
 *   by a report whose state shows no latch and whose Lider read was clean (outcome `ok`), since a
 *   Turnstile latch lapses on its own after 20 h.
 * - A step that failed because the login is latched (`failure: "latched"`, the Santander session)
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
  ingestNoticeFamilyOfKey,
  ingestNoticeTitle,
  keyedNoticesJudge,
  type IngestPollKind,
  type IngestRunCompletion,
  type IngestRunUnit,
  type IngestRunKind,
} from "nw-tracker-contracts";
import { hasOpenAppMessage, openAppMessageKeys, raiseConditionOnce, resolveAppMessages } from "./appMessages.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { formatRunStepLines, hourlyFailureBadges, isLoudFailure, type DailyRunStep, type PreviousRun, type RunFailureShape } from "./dailyRunLog.js";
import { db } from "./db.js";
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
    const body = [...formatRunStepLines(f.steps), "", `Open until a later run of the unit passes (a poll or the unit run alone).`].join("\n");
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

/**
 * Whether the unit's latest failure is covered: walking its recorded non-dry runs newest first
 * (the poll's runs and the unit runs of that unit), the newest record of every step that failed in
 * the latest record with a failure is a pass. True when no failing record is on file (nothing
 * left to pass). `switchedOff`: steps that count as settled without a pass, because the
 * installation switched their source off.
 */
export function unitFailureCovered(poll: IngestPollKind, unit: string, switchedOff: ReadonlySet<string> = new Set()): boolean {
  const newest = new Map<string, boolean>();
  for (const run of unitRunHistory(poll, unit)) {
    const failed = [...new Set(run.steps.filter(isLoudFailure).map((s) => s.label))];
    if (failed.length > 0) return failed.every((label) => newest.get(label) === true || switchedOff.has(label));
    for (const s of run.steps) if (!newest.has(s.label)) newest.set(s.label, s.ok);
  }
  return true;
}

/**
 * Resolve the open key of each unit that passed in this run (it ran steps and none failed loudly)
 * once its latest failure is covered ({@link unitFailureCovered}). `steps` are the run's; for a unit
 * run, `soloUnit` names its unit (an older unit run's steps name none).
 */
export function resolvePassedIngestUnits(poll: IngestPollKind, steps: readonly DailyRunStep[], soloUnit: string | null = null): string[] {
  const byUnit = new Map<string, DailyRunStep[]>();
  for (const s of steps) {
    const unit = soloUnit ?? s.unit;
    if (unit === undefined || !Object.hasOwn(pollUnitTable(poll), unit)) continue;
    byUnit.set(unit, [...(byUnit.get(unit) ?? []), s]);
  }
  const resolved: string[] = [];
  for (const [unit, unitSteps] of byUnit) {
    if (unitSteps.some(isLoudFailure) || !unitSteps.some((s) => s.ok)) continue;
    const key = ingestUnitConditionKey(poll, unit);
    if (!hasOpenAppMessage(key) || !unitFailureCovered(poll, unit)) continue;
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
    if (!hasOpenAppMessage(key) || !unitFailureCovered(poll, unit.id, off)) continue;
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
      const body = `${n.text}\n\nStep: ${s.label}. Open until a run of the step no longer reports it.`;
      if (raiseConditionOnce(n.key, ingestNoticeTitle(family), body, { jobId: opts.jobId ?? null })) raised.push(n.key);
    }
  }
  const judgments = steps.filter((s) => s.ok).flatMap((s) => (s.keyed_notices ? [s.keyed_notices] : []));
  const resolved: string[] = [];
  for (const key of openAppMessageKeys(INGEST_NOTICE_KEY_PREFIX)) {
    if (listed.has(key) || !judgments.some((k) => keyedNoticesJudge(k, key))) continue;
    resolveAppMessages(key);
    resolved.push(key);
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

function raiseBankLogin(bank: BankLoginBank, body: string, jobId: number | null): boolean {
  return raiseConditionOnce(bankLoginConditionKey(bank), bankLoginTitle(bank), body, { jobId });
}

const SANTANDER_LATCH_BODY = {
  credentials:
    "The bank rejected the stored clave, so logins are latched off. Log in by hand to confirm the current clave and store it in the Keychain; the latch clears itself on the next run.",
  challenge:
    "The bank asked to confirm the login (a push or a code), which an unattended run cannot answer, so logins are latched off. Run the Santander fetch by hand with --force while at hand: it waits 3 minutes for you to approve it in the bank's app.",
  unknown: "Logins are latched off after a rejected clave or a confirmation step (see the run log).",
} as const;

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
  if (lider.latched == null) {
    // A Turnstile latch lapses after 20 h whatever the site does: only a clean read ends it.
    if (completion.lider?.outcome === "ok") resolveAppMessages(bankLoginConditionKey("lider"));
    return;
  }
  if (lider.latched === "login_rejected") {
    raiseBankLogin("lider", "Lider BCI rejected the stored clave, so logins are latched off until the Keychain item is updated.", jobId);
    return;
  }
  // A Turnstile latch clears itself after 20 h: only a second one with no clean read between is a condition.
  if (completion.lider?.outcome !== "turnstile") return;
  const before = db
    .prepare(
      `SELECT lider_outcome FROM ingest_runs
       WHERE id <> ? AND finished_at <= ? AND lider_outcome IN ('turnstile', 'ok') AND (dry_run IS NULL OR dry_run = 0)
       ORDER BY finished_at DESC, id DESC LIMIT 1`
    )
    .get(runId, completion.finished_at) as { lider_outcome: "turnstile" | "ok" } | undefined;
  if (before?.lider_outcome === "turnstile") {
    raiseBankLogin(
      "lider",
      "Cloudflare's Turnstile check failed on two Lider BCI reads in a row, with no clean read between. The latch clears itself after 20 h; a run by hand retries past it.",
      jobId
    );
  }
}
