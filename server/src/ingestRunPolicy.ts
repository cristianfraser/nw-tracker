import {
  LIDER_MIN_GAP_AFTER_ATTEMPT_MINUTES,
  SANTANDER_MIN_GAP_AFTER_ATTEMPT_MINUTES,
  type IngestPollKind,
  type LiderState,
  type SantanderFetchMode,
  type SantanderState,
} from "nw-tracker-contracts";
import { chileCalendarAddDays, chileWallClockAt, dateAtTimeZoneWallClock } from "./chileDate.js";
import { DAILY_RUN_REPEAT_WINDOW_MINUTES } from "./dailyRunLog.js";
import { mortgageCuotaCycleOf, mortgageCuotaWindow } from "./mortgageCuotaDay.js";

/**
 * When the ingest service runs (docs/ingest-split-plan.md, Phase 2) — one pure decision:
 *
 * - The nightly (daily) run answers one slot of the hourly grid: `DAILY_SLOT_HOUR_CHILE`:30 Chile
 *   (22:30), and the hourly poll leaves that slot to it. A slot the machine slept through runs on wake
 *   (the latest slot only — three nights asleep is one catch-up run, not three). A slot is
 *   already answered when a run requested for it exists or any daily run was recorded after it
 *   (a manual run, or a LaunchAgent run before this scheduler took over), and is skipped when a
 *   run finished less than an hour ago (a manual run just before the slot).
 * - The hourly poll answers the :30 slot of every hour, plus one extra slot at 07:00 Chile
 *   on the loan's cuota day while the mortgage lender's quote of the cycle's cuota is not stored
 *   (`metlifeQuoteSlotAtOrBefore`): the bank posts the new cuota overnight, and the 07:00 run
 *   reads it before the user pays.
 * - A slot answered here is queued (docs/job-queue-plan.md): a run in flight makes it wait in the
 *   queue, never skipped — an hourly that waits past the next slot is absorbed by it.
 */

/**
 * The hour (Chile) of the daily run's slot: the :30 slot of this hour of the hourly grid runs the
 * daily poll instead of the hourly one. Moving the daily run is changing this number (any hour:
 * the slot is always on the grid, so no hourly runs right beside it).
 */
export const DAILY_SLOT_HOUR_CHILE = 22;
/** The daily slot's minute: the hourly grid's (Chile's UTC offset is whole hours). */
const DAILY_SLOT_MINUTE = 30;
const HOUR_MS = 3_600_000;
const HALF_HOUR_MS = 1_800_000;

/** The daily slot as a Chile wall-clock label («22:30»), for reasons and notes. */
export const DAILY_SLOT_LABEL = `${String(DAILY_SLOT_HOUR_CHILE).padStart(2, "0")}:${String(DAILY_SLOT_MINUTE).padStart(2, "0")}`;

/** The latest daily slot (`DAILY_SLOT_HOUR_CHILE`:30 Chile) at or before `now`. */
export function nightlySlotAtOrBefore(now: Date): Date {
  const wall = chileWallClockAt(now);
  const today = dateAtTimeZoneWallClock(wall.ymd, DAILY_SLOT_HOUR_CHILE, DAILY_SLOT_MINUTE, "America/Santiago");
  if (today.getTime() <= now.getTime()) return today;
  return dateAtTimeZoneWallClock(chileCalendarAddDays(wall.ymd, -1), DAILY_SLOT_HOUR_CHILE, DAILY_SLOT_MINUTE, "America/Santiago");
}

/** The latest :30 at or before `now` (Chile's UTC offset is whole hours, so :30 local is :30 UTC). */
export function hourlySlotAtOrBefore(now: Date): Date {
  return new Date(Math.floor((now.getTime() - HALF_HOUR_MS) / HOUR_MS) * HOUR_MS + HALF_HOUR_MS);
}

/** The next slot of each kind strictly after `now` (the nightly ±1 h across a DST change is fine for display). */
const MAIL_PROBE_MS = 2 * 60_000;
function nextAlignedMailProbe(now: Date): number {
  return Math.floor(now.getTime() / MAIL_PROBE_MS) * MAIL_PROBE_MS + MAIL_PROBE_MS;
}

export function nextIngestSlotsAfter(now: Date): Record<IngestPollKind, Date> {
  const nightly = nightlySlotAtOrBefore(new Date(now.getTime() + 24 * HOUR_MS));
  const nextGrid = hourlySlotAtOrBefore(now).getTime() + HOUR_MS;
  // The daily slot is the nightly's: the next hourly poll is the slot after it.
  const hourly = new Date(nextGrid === nightlySlotAtOrBefore(new Date(nextGrid)).getTime() ? nextGrid + HOUR_MS : nextGrid);
  // The mail poll has no slot: it runs when its probe finds mail (`ingestMailProbe.ts`), within minutes.
  return { hourly, nightly, mail: new Date(nextAlignedMailProbe(now)) };
}

export type IngestSchedulerInputs = {
  now: Date;
  /** Latest nightly slot a row answers (requested, finished or skipped — not one that never started) or a queue job was enqueued for. */
  lastNightlySlot: Date | null;
  /** Latest hourly slot a row answers or a queue job was enqueued for, whatever became of it. */
  lastHourlySlot: Date | null;
  /** The most recent daily run recorded in `ingest_runs` (any outcome, any trigger). */
  lastDailyRunAt: Date | null;
  /** An hourly slot outside the :30 grid that is due (`metlifeQuoteSlotAtOrBefore`), or null. */
  extraHourlySlot?: Date | null;
};

export type IngestSchedulerDecision =
  | { action: "request"; kind: IngestPollKind; slot: Date; reason: string }
  | { action: "skip"; kind: IngestPollKind; slot: Date; reason: string }
  | { action: "idle" };

function minutes(ms: number): number {
  return Math.round(ms / 60_000);
}

function slotLabel(slot: Date, now: Date): string {
  const late = now.getTime() - slot.getTime();
  return late < 10 * 60_000 ? "on time" : `${minutes(late)} min late (the machine was likely asleep)`;
}

export function decideIngestRun(inputs: IngestSchedulerInputs): IngestSchedulerDecision {
  const { now } = inputs;

  const nightly = nightlySlotAtOrBefore(now);
  const nightlyAnswered =
    (inputs.lastNightlySlot != null && inputs.lastNightlySlot.getTime() >= nightly.getTime()) ||
    (inputs.lastDailyRunAt != null && inputs.lastDailyRunAt.getTime() >= nightly.getTime());
  if (!nightlyAnswered) {
    const sinceLast = inputs.lastDailyRunAt ? now.getTime() - inputs.lastDailyRunAt.getTime() : null;
    if (sinceLast != null && sinceLast >= 0 && sinceLast < DAILY_RUN_REPEAT_WINDOW_MINUTES * 60_000) {
      return {
        action: "skip",
        kind: "nightly",
        slot: nightly,
        reason: `a full sources poll finished ${minutes(sinceLast)} min ago`,
      };
    }
    return { action: "request", kind: "nightly", slot: nightly, reason: `${DAILY_SLOT_LABEL} slot, ${slotLabel(nightly, now)}` };
  }

  // The daily slot is one of the grid's: the daily run answers it, so the hourly poll waits for the next.
  const grid = hourlySlotAtOrBefore(now);
  if (grid.getTime() === nightly.getTime() && (inputs.extraHourlySlot == null || inputs.extraHourlySlot.getTime() <= grid.getTime())) {
    return { action: "idle" };
  }
  const extra = inputs.extraHourlySlot;
  const useExtra = extra != null && extra.getTime() <= now.getTime() && extra.getTime() > grid.getTime();
  const hourly = useExtra ? extra : grid;
  if (inputs.lastHourlySlot == null || inputs.lastHourlySlot.getTime() < hourly.getTime()) {
    const label = useExtra ? "07:00 lender-quote slot" : ":30 slot";
    return { action: "request", kind: "hourly", slot: hourly, reason: `${label}, ${slotLabel(hourly, now)}` };
  }
  return { action: "idle" };
}

/**
 * What an hourly poll decides about one bank read: ask for it, or leave it out and say why (the
 * reason travels in the run request and is shown on the run's unit; nothing branches on its text).
 */
export type PollDecision<T> = { request: T } | { skip: string };

/** The request a decision carries, or null when it skips. */
export function pollRequest<T>(d: PollDecision<T> | null): T | null {
  return d != null && "request" in d ? d.request : null;
}

/** The skip reason a decision carries, or undefined when it asks. */
export function pollSkip<T>(d: PollDecision<T> | null): string | undefined {
  return d != null && "skip" in d ? d.skip : undefined;
}

function recentAttemptSkip(now: Date, lastAttemptAt: string | null, gapMinutes: number, what: string): { skip: string } | null {
  if (!lastAttemptAt) return null;
  const since = now.getTime() - new Date(lastAttemptAt).getTime();
  if (since >= gapMinutes * 60_000) return null;
  return { skip: `${what} was tried ${minutes(since)} min ago (gap ${gapMinutes} min)` };
}

function nightlyClearanceSkip(now: Date): { skip: string } | null {
  const nextNightly = nightlySlotAtOrBefore(new Date(now.getTime() + 24 * HOUR_MS));
  const until = nextNightly.getTime() - now.getTime();
  if (until >= BALANCE_POLL_NIGHTLY_CLEARANCE_MINUTES * 60_000) return null;
  return { skip: `the full sources poll starts in ${minutes(until)} min and reads it (clearance ${BALANCE_POLL_NIGHTLY_CLEARANCE_MINUTES} min)` };
}

/**
 * No balance poll this close to the daily slot: the daily run logs in anyway. On schedule the
 * hourly before it is a full hour earlier, so this only holds back a late or manual-adjacent poll.
 */
export const BALANCE_POLL_NIGHTLY_CLEARANCE_MINUTES = 45;

export type SantanderBalancePollInputs = {
  now: Date;
  /** The feeder's bank facts from its latest report; null before the first report. */
  state: SantanderState | null;
  /** A run the user started by hand skips the preventive guards (the gap, the daily-slot clearance); the latch stands. */
  manual?: boolean;
};

/**
 * Whether an hourly poll opens the bank for a balance poll: every hour, except when the login is
 * latched off (a credentials rejection or a confirmation step), when the bank was tried moments ago (the nightly's
 * own fetch, a manual run) or when the daily slot is near. The poll compares every product's
 * stated balance with the app and reads only the movements of the ones that disagree — a movement
 * made anywhere (by the user or not) shows within the hour. A manual run skips the gap and the
 * daily-slot clearance and keeps the latch.
 */
export function decideSantanderBalancePoll(i: SantanderBalancePollInputs): PollDecision<{ mode: SantanderFetchMode; reason: string }> {
  if (i.state?.login_latched) return { skip: "the login is latched off after a credentials rejection or a confirmation step" };
  if (!i.manual) {
    const gap = recentAttemptSkip(i.now, i.state?.last_attempt_at ?? null, SANTANDER_MIN_GAP_AFTER_ATTEMPT_MINUTES, "the bank");
    if (gap) return gap;
    const clearance = nightlyClearanceSkip(i.now);
    if (clearance) return clearance;
  }
  return { request: { mode: "balance-poll", reason: "hourly: the bank's balances against the app" } };
}

/**
 * Whether an hourly poll reads Lider BCI's card site (its open-cycle listing, then the cupo
 * check): every hour, except when the clave was rejected (three
 * failures block it at the bank) or the program just failed the site's check (`turnstile`), when the
 * site was tried moments ago,
 * or when the daily slot is near (the nightly reads it anyway). The facts are the feeder's, from
 * its latest run report; none yet (a feeder before the read, or no report) asks. A manual run
 * skips the gap, the daily-slot clearance and the Turnstile latch and keeps the rejected-clave latch. A site that waits for a
 * person (`hand_check`) is asked for all the same: the feeder declines while its latch stands
 * (`liderVeto`), and only it sees that someone signed in since its last report.
 */
export function decideLiderPoll(i: { now: Date; state: LiderState | null; manual?: boolean }): PollDecision<{ reason: string }> {
  if (i.state?.latched === "login_rejected") return { skip: "the login is latched off after the clave was rejected" };
  if (i.state?.latched === "turnstile" && !i.manual) return { skip: "Cloudflare Turnstile failed; the site is latched off for now" };
  if (!i.manual) {
    const gap = recentAttemptSkip(i.now, i.state?.last_attempt_at ?? null, LIDER_MIN_GAP_AFTER_ATTEMPT_MINUTES, "the site");
    if (gap) return gap;
    const clearance = nightlyClearanceSkip(i.now);
    if (clearance) return clearance;
  }
  return { request: { reason: "hourly: the Lider BCI card's open cycle and cupo" } };
}

// ---------------------------------------------------------------------------------------------
// The bank's promotions page (`fetch:santander-promos`, docs/history/santander-promos-calendar-plan.md §7)

/** The day's read of the promotions page is the first hourly poll at or after this Chile hour. */
export const SANTANDER_PROMOS_READ_HOUR_CHILE = 7;
/**
 * After a failed read (a bot wall, a launch that timed out) the page is not read again for this long:
 * the third hourly poll after it retries (a little under 3 h, so a step that started a few minutes
 * into its run does not push the retry to the fourth).
 */
export const SANTANDER_PROMOS_RETRY_GAP_MINUTES = 170;

export type SantanderPromosReadInputs = {
  now: Date;
  /** When the newest clean read of the page started (a non-dry run whose promotions step passed), or null. */
  lastCleanReadAt: Date | null;
  /** When the newest failed read started, or null (one older than the last clean read is ignored). */
  lastFailedReadAt: Date | null;
  /** The latest last day of a stored promotion of the bank (`card_promotions.valid_until`), or null. */
  latestValidUntil: string | null;
  /** A run the user started by hand reads the page. */
  manual?: boolean;
};

function chileClockLabel(at: Date): string {
  const w = chileWallClockAt(at);
  return `${w.ymd} ${String(w.hour).padStart(2, "0")}:${String(w.minute).padStart(2, "0")}`;
}

/**
 * Whether an hourly poll reads the bank's promotions page. The page changes a few times a month and
 * each read launches a Chrome, so it is read once a Chile day — the first poll from 07:00 — and
 * again the first poll after the stored promotion's last day (whatever the hour: the next one may
 * have started), never within `SANTANDER_PROMOS_RETRY_GAP_MINUTES` of a failed read. A manual run
 * reads it.
 */
export function decideSantanderPromosRead(i: SantanderPromosReadInputs): PollDecision<{ reason: string }> {
  if (i.manual) return { request: { reason: "manual run: the promotions page" } };
  const failedSinceClean = i.lastFailedReadAt != null && (i.lastCleanReadAt == null || i.lastFailedReadAt > i.lastCleanReadAt);
  if (failedSinceClean) {
    const since = i.now.getTime() - i.lastFailedReadAt!.getTime();
    if (since < SANTANDER_PROMOS_RETRY_GAP_MINUTES * 60_000) {
      return { skip: `the last read failed ${minutes(since)} min ago (retry gap ${SANTANDER_PROMOS_RETRY_GAP_MINUTES} min)` };
    }
  }
  const wall = chileWallClockAt(i.now);
  const lastDay = i.lastCleanReadAt ? chileWallClockAt(i.lastCleanReadAt).ymd : null;
  if (i.latestValidUntil != null && i.latestValidUntil < wall.ymd && (lastDay == null || lastDay <= i.latestValidUntil)) {
    return { request: { reason: `the promotion ending ${i.latestValidUntil} has ended: reading for the next one` } };
  }
  if (i.lastCleanReadAt == null) return { request: { reason: "no clean read of the page on record" } };
  if (lastDay! >= wall.ymd) {
    return { skip: `read at ${chileClockLabel(i.lastCleanReadAt)} Chile; next read tomorrow from ${String(SANTANDER_PROMOS_READ_HOUR_CHILE).padStart(2, "0")}:00` };
  }
  if (wall.hour < SANTANDER_PROMOS_READ_HOUR_CHILE) {
    return { skip: `the day's read is from ${String(SANTANDER_PROMOS_READ_HOUR_CHILE).padStart(2, "0")}:00 Chile (last read ${chileClockLabel(i.lastCleanReadAt)})` };
  }
  return { request: { reason: `the day's read (last read ${chileClockLabel(i.lastCleanReadAt)} Chile)` } };
}

/**
 * Tonight's AFP UNO read: every nightly. The read sends the website's balance; its cuotas against
 * the ledger's decide whether the certificates are read (`applyPensionAccountBalance`), so no
 * calendar rule is needed here.
 */
export function decideAfpUnoFetch(): { reason: string } {
  return { reason: "nightly: the website's balance against the ledger" };
}

/**
 * Day of the month from which the previous payroll month's AFC contribution is looked for:
 * Previred's electronic deadline is the 13th, and the fund credits a few days later (the
 * September 2026 contribution, paid on the 9th, showed on the 21st).
 */
export const AFC_CONTRIBUTION_WINDOW_DAY = 14;

/**
 * Whether tonight's nightly reads the AFC's sucursal virtual. A payslip for month M says an AFC
 * contribution for M is coming (the employer pays it through Previred during M+1), so from the
 * 14th of M+1 the read runs every night until M's contribution is in the ledger, then nothing
 * until the next payslip's month; a month with no payslip costs no read. `overdue` once M+1 has
 * ended without it — the fetcher then fails its step, so an employer that stopped paying is
 * noticed. The mailed cartolas do not go through this rule: the runner reads the AFC the night
 * a cartola is staged, whatever the server said.
 */
export function decideAfcFetch(i: {
  now: Date;
  /** Newest salary payslip's period (YYYY-MM), or null. */
  latestSalaryPayslipPeriod: string | null;
  /** Newest AFC contribution period in the ledger (YYYY-MM), or null. */
  latestContributionPeriod: string | null;
}): { reason: string; expected_period: string; overdue: boolean } | null {
  const expected = i.latestSalaryPayslipPeriod;
  if (expected == null) return null;
  if (i.latestContributionPeriod != null && i.latestContributionPeriod >= expected) return null;
  const today = chileWallClockAt(i.now).ymd;
  const [y, m] = [Number(expected.slice(0, 4)), Number(expected.slice(5, 7))];
  const ym = (year: number, month: number) => `${year + Math.floor((month - 1) / 12)}-${String(((month - 1) % 12) + 1).padStart(2, "0")}`;
  const windowStart = `${ym(y, m + 1)}-${String(AFC_CONTRIBUTION_WINDOW_DAY).padStart(2, "0")}`;
  if (today < windowStart) return null;
  const overdue = today >= `${ym(y, m + 2)}-01`;
  return {
    reason: `no AFC contribution for ${expected} in the ledger yet (payslip on file, window from ${windowStart})${overdue ? " — overdue" : ""}`,
    expected_period: expected,
    overdue,
  };
}

/** The last day of a month on which the nightly still looks for the previous month's payslip. */
export const PAYSLIP_FETCH_LAST_DAY_OF_MONTH = 15;

/**
 * Whether tonight's nightly reads the employer's payroll portal, imports the payslips, or both.
 * The liquidación of month M is published and mailed around its last business day (payday). The
 * mail is fetched every night (`fetch:buk-payslip-mails`); the portal is the second reading of the
 * same month, compared with the mailed copy by the parser, so from the 1st of M+1 through the 15th
 * every nightly asks for it (`period` = M) whether or not the payslip is already stored: the
 * feeder skips the portal, without signing in, once it holds the portal's copy of M. A month
 * whose payslip never appears (no job) costs fifteen reads, then the nightly stops asking. The
 * import alone runs while the newest payslip has no deposit paired: pairing reads the income lines,
 * the daily feed's credits included, so the import pairs it the night the salary lands.
 */
export function decidePayslipsRun(i: {
  now: Date;
  /** Newest stored payslip: its period (YYYY-MM) and whether a deposit is paired with it. */
  latest: { period: string; paired: boolean } | null;
}): { fetch: boolean; reason: string; period: string | null } | null {
  const today = chileWallClockAt(i.now).ymd;
  const day = Number(today.slice(8, 10));
  const [y, m] = [Number(today.slice(0, 4)), Number(today.slice(5, 7))];
  const previous = m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, "0")}`;
  if (day <= PAYSLIP_FETCH_LAST_DAY_OF_MONTH) {
    const stored = i.latest != null && i.latest.period >= previous;
    return {
      fetch: true,
      reason: stored ? `the portal's copy of ${previous} (second reading; skipped once on file)` : `no payslip for ${previous} yet`,
      period: previous,
    };
  }
  if (i.latest && !i.latest.paired && i.latest.period >= previous) {
    return { fetch: false, reason: `payslip ${i.latest.period} has no deposit paired yet`, period: null };
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// The mortgage lender's portal (MetLife Hipotecario)

/** The extra hourly run on the quote day, in Chile hours. */
export const METLIFE_QUOTE_HOUR_CHILE = 7;
/** The portal is never read twice within this long (every sign-in mails a code). */
export const METLIFE_READ_MIN_GAP_MINUTES = 60;
/** A payment receipt asks for a `posted` read for this many days; then the nightly quote reads (or the user) take over. */
export const METLIFE_POSTED_READ_WINDOW_DAYS = 10;

/**
 * What says when the portal quotes the next cuota: the loan's own day (`loan.cuota_day`: the bank posts the
 * cuota overnight before it, and its window opens on it); or, while no loan is on file to state one, the last
 * due day the readings that wait name (null: no reading yet).
 */
export type MetlifeQuoteDays = { cuota_day: number } | { stated_until: string | null };

/** The cuota that can be paid at `now`, and the month its lender calls it due in: the one its window ends in. */
function metlifeCycleAt(ymd: string, cuotaDay: number): { start: string; dueMonth: string } {
  const { start, end } = mortgageCuotaWindow(mortgageCuotaCycleOf(ymd, cuotaDay), cuotaDay);
  return { start, dueMonth: end.slice(0, 7) };
}

/**
 * Whether the cycle's quote is missing: from 07:00 Chile on the cuota's day to the end of its window, no
 * stored quote names a due day in the month the window ends in (or later). With no loan on file, once
 * the last due day stated has passed: only then does the portal have another cuota to quote.
 */
export function metlifeQuoteMissing(now: Date, days: MetlifeQuoteDays, latestQuoteDueOn: string | null): boolean {
  const wall = chileWallClockAt(now);
  if ("stated_until" in days) return days.stated_until == null || days.stated_until < wall.ymd;
  const { start, dueMonth } = metlifeCycleAt(wall.ymd, days.cuota_day);
  if (wall.ymd === start && wall.hour < METLIFE_QUOTE_HOUR_CHILE) return false;
  return latestQuoteDueOn == null || latestQuoteDueOn.slice(0, 7) < dueMonth;
}

/** 07:00 Chile on the cuota's day, when `now` is on or after it that same day and the quote is missing; else null. */
export function metlifeQuoteSlotAtOrBefore(now: Date, days: MetlifeQuoteDays | null, latestQuoteDueOn: string | null): Date | null {
  if (days == null || "stated_until" in days) return null;
  const wall = chileWallClockAt(now);
  if (metlifeCycleAt(wall.ymd, days.cuota_day).start !== wall.ymd || !metlifeQuoteMissing(now, days, latestQuoteDueOn)) return null;
  return dateAtTimeZoneWallClock(wall.ymd, METLIFE_QUOTE_HOUR_CHILE, 0, "America/Santiago");
}

/**
 * Whether this run reads the mortgage lender's portal, and why: `posted` while a payment receipt
 * of the last `METLIFE_POSTED_READ_WINDOW_DAYS` names a cuota due after the ledger's last one (the
 * portal states the posted cuota's parts and the balance after it); else `quote` while the cycle's
 * quote is missing (`metlifeQuoteMissing`) and its cuota is not in the ledger; else null. Never within
 * `METLIFE_READ_MIN_GAP_MINUTES` of the last run that asked for a read, and never without `quoteDays`.
 */
export function decideMetlifeRead(i: {
  now: Date;
  /** Null when the portal is not one to read (`metlifeReadInputs`). */
  quoteDays: MetlifeQuoteDays | null;
  /** Latest due day a stored quote of the loan names, or null. */
  latestQuoteDueOn: string | null;
  /** The month (YYYY-MM) the last regular cuota known (the ledger's, or a waiting reading's) was due in, or null. */
  ledgerLastDueMonth: string | null;
  /** The stored payment receipts of the lender's credit: the cuota's due day and the payment day. */
  receipts: readonly { due_on: string; paid_on: string }[];
  /** When the last run that asked for a read was requested, or null. */
  lastReadRequestedAt: Date | null;
}): { mode: "quote" | "posted"; reason: string } | null {
  if (i.quoteDays == null) return null;
  if (i.lastReadRequestedAt != null) {
    const since = i.now.getTime() - i.lastReadRequestedAt.getTime();
    if (since >= 0 && since < METLIFE_READ_MIN_GAP_MINUTES * 60_000) return null;
  }
  const today = chileWallClockAt(i.now).ymd;
  const since = chileCalendarAddDays(today, -METLIFE_POSTED_READ_WINDOW_DAYS);
  const awaiting = i.receipts
    .filter((r) => r.paid_on >= since && (i.ledgerLastDueMonth == null || r.due_on.slice(0, 7) > i.ledgerLastDueMonth))
    .sort((a, b) => (a.due_on < b.due_on ? -1 : 1))[0];
  if (awaiting) {
    return { mode: "posted", reason: `a payment receipt (paid ${awaiting.paid_on}) names the cuota due ${awaiting.due_on}, which the ledger lacks` };
  }
  // A cuota paid before its quote was read has none any more: the portal lists only what is unpaid.
  const paid = "cuota_day" in i.quoteDays && i.ledgerLastDueMonth != null && i.ledgerLastDueMonth >= metlifeCycleAt(today, i.quoteDays.cuota_day).dueMonth;
  if (!paid && metlifeQuoteMissing(i.now, i.quoteDays, i.latestQuoteDueOn)) {
    return {
      mode: "quote",
      reason: `no quote for ${"cuota_day" in i.quoteDays ? `the cuota due in ${metlifeCycleAt(today, i.quoteDays.cuota_day).dueMonth}` : "the next cuota"} yet (latest quote due ${i.latestQuoteDueOn ?? "none"})`,
    };
  }
  return null;
}
