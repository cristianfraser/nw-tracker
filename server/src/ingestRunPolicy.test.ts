import { describe, expect, it } from "vitest";
import type { LiderState, SantanderState } from "nw-tracker-contracts";
import {
  nextIngestSlotsAfter,
  decideAfcFetch,
  decideMetlifeRead,
  decidePayslipsRun,
  metlifeQuoteMissing,
  metlifeQuoteSlotAtOrBefore,
  decideIngestRun,
  decideLiderPoll,
  decideSantanderBalancePoll,
  decideSantanderPromosRead,
  hourlySlotAtOrBefore,
  nightlySlotAtOrBefore,
  type IngestSchedulerInputs,
} from "./ingestRunPolicy.js";

/** 2026-09-30 is UTC−3 in Chile (spring-forward was 2026-09-06): 22:30 Chile = 01:30Z next day. */
const at = (iso: string) => new Date(iso);
const NIGHTLY_0930 = at("2026-10-01T01:30:00Z"); // 2026-09-30 22:30 Chile
const NIGHTLY_0929 = at("2026-09-30T01:30:00Z"); // 2026-09-29 22:30 Chile

function inputs(over: Partial<IngestSchedulerInputs>): IngestSchedulerInputs {
  return {
    now: at("2026-09-30T18:10:00Z"),
    lastNightlySlot: NIGHTLY_0929,
    lastHourlySlot: at("2026-09-30T17:30:00Z"),
    lastDailyRunAt: at("2026-09-30T01:50:00Z"),
    ...over,
  };
}

describe("slots", () => {
  it("finds the latest 22:30 Chile at or before now", () => {
    expect(nightlySlotAtOrBefore(at("2026-09-30T18:10:00Z"))).toEqual(NIGHTLY_0929);
    expect(nightlySlotAtOrBefore(NIGHTLY_0930)).toEqual(NIGHTLY_0930);
    expect(nightlySlotAtOrBefore(at("2026-10-01T01:29:59Z"))).toEqual(NIGHTLY_0929);
    // Winter time (UTC−4): 22:30 Chile = 02:30Z.
    expect(nightlySlotAtOrBefore(at("2026-07-15T12:00:00Z"))).toEqual(at("2026-07-15T02:30:00Z"));
  });

  it("finds the latest :30", () => {
    expect(hourlySlotAtOrBefore(at("2026-09-30T18:10:00Z"))).toEqual(at("2026-09-30T17:30:00Z"));
    expect(hourlySlotAtOrBefore(at("2026-09-30T18:30:00Z"))).toEqual(at("2026-09-30T18:30:00Z"));
    expect(hourlySlotAtOrBefore(at("2026-10-01T00:05:00Z"))).toEqual(at("2026-09-30T23:30:00Z"));
  });
});

describe("decideIngestRun", () => {
  it("does nothing between slots", () => {
    expect(decideIngestRun(inputs({}))).toEqual({ action: "idle" });
  });

  it("asks for the hourly poll at :30", () => {
    expect(decideIngestRun(inputs({ now: at("2026-09-30T18:30:05Z") }))).toMatchObject({
      action: "request",
      kind: "hourly",
      slot: at("2026-09-30T18:30:00Z"),
      reason: ":30 slot, on time",
    });
  });

  it("asks for the nightly at 22:30, in place of that slot's hourly", () => {
    expect(
      decideIngestRun(inputs({ now: at("2026-10-01T01:30:20Z"), lastHourlySlot: at("2026-10-01T00:30:00Z") }))
    ).toMatchObject({ action: "request", kind: "nightly", slot: NIGHTLY_0930, reason: "22:30 slot, on time" });
  });

  it("leaves the daily slot to the daily run: no hourly at 22:30, the next one at 23:30", () => {
    const answered = { lastNightlySlot: NIGHTLY_0930, lastHourlySlot: at("2026-10-01T00:30:00Z") };
    expect(decideIngestRun(inputs({ ...answered, now: at("2026-10-01T01:35:00Z") }))).toEqual({ action: "idle" });
    expect(decideIngestRun(inputs({ ...answered, now: at("2026-10-01T02:29:00Z") }))).toEqual({ action: "idle" });
    expect(decideIngestRun(inputs({ ...answered, now: at("2026-10-01T02:30:05Z") }))).toMatchObject({
      action: "request",
      kind: "hourly",
      slot: at("2026-10-01T02:30:00Z"),
    });
  });

  it("runs a slept-through 22:30 on wake, once", () => {
    const wake = at("2026-10-01T07:21:00Z"); // 04:21 Chile
    const d = decideIngestRun(inputs({ now: wake, lastHourlySlot: at("2026-09-30T23:30:00Z") }));
    expect(d).toMatchObject({ action: "request", kind: "nightly", slot: NIGHTLY_0930 });
    expect(d.action === "request" && d.reason).toMatch(/351 min late/);
    // Once that slot is queued, the hour's poll is next (it waits in the queue behind the nightly).
    expect(
      decideIngestRun(inputs({ now: wake, lastNightlySlot: NIGHTLY_0930, lastHourlySlot: at("2026-09-30T23:30:00Z") }))
    ).toMatchObject({ action: "request", kind: "hourly", slot: at("2026-10-01T06:30:00Z") });
  });

  it("counts a daily run recorded after the slot as its answer (a LaunchAgent or manual run)", () => {
    expect(
      decideIngestRun(inputs({ now: at("2026-10-01T02:10:00Z"), lastNightlySlot: null, lastDailyRunAt: at("2026-10-01T01:42:00Z"), lastHourlySlot: at("2026-10-01T00:30:00Z") }))
    ).toEqual({ action: "idle" });
  });

  it("skips the slot right behind a run that finished less than an hour ago", () => {
    expect(
      decideIngestRun(inputs({ now: at("2026-10-01T01:30:30Z"), lastDailyRunAt: at("2026-10-01T01:10:00Z") }))
    ).toMatchObject({ action: "skip", kind: "nightly", slot: NIGHTLY_0930, reason: "a full sources poll finished 21 min ago" });
    // An afternoon run does not cancel the evening's (2026-09-25).
    expect(
      decideIngestRun(inputs({ now: at("2026-10-01T01:30:30Z"), lastDailyRunAt: at("2026-09-30T15:55:00Z") }))
    ).toMatchObject({ action: "request", kind: "nightly" });
  });

  it("asks for the 23:30 poll after a daily that finished at 22:40: the repeat window holds back only a second daily", () => {
    expect(
      decideIngestRun(inputs({ now: at("2026-10-01T02:30:20Z"), lastNightlySlot: NIGHTLY_0930, lastDailyRunAt: at("2026-10-01T01:40:00Z"), lastHourlySlot: at("2026-10-01T00:30:00Z") }))
    ).toMatchObject({ action: "request", kind: "hourly", slot: at("2026-10-01T02:30:00Z") });
  });

  it("starts with the latest hourly slot when no hourly has run yet", () => {
    expect(decideIngestRun(inputs({ lastHourlySlot: null }))).toMatchObject({
      action: "request",
      kind: "hourly",
      slot: at("2026-09-30T17:30:00Z"),
    });
  });
});

describe("decideLiderPoll", () => {
  const state = (over: Partial<LiderState> = {}): LiderState => ({
    last_attempt_at: "2026-09-30T14:30:30.000Z",
    last_success_at: "2026-09-30T14:30:30.000Z",
    latched: null,
    ...over,
  });

  it("reads every hour, before the first report too", () => {
    expect(decideLiderPoll({ now: at("2026-09-30T15:30:00Z"), state: state() })).toEqual({
      request: { reason: "hourly: the Lider BCI card's open cycle and cupo" },
    });
    expect(decideLiderPoll({ now: at("2026-09-30T15:30:00Z"), state: null })).toHaveProperty("request");
  });

  it("skips on a rejected clave, a failed check and right after an attempt; a wait for a person is the feeder's to decline", () => {
    const now = at("2026-09-30T15:30:00Z");
    expect(decideLiderPoll({ now, state: state({ latched: "login_rejected" }) })).toHaveProperty("skip");
    expect(decideLiderPoll({ now, state: state({ latched: "turnstile" }) })).toHaveProperty("skip");
    expect(decideLiderPoll({ now, state: state({ latched: "turnstile" }), manual: true })).toHaveProperty("request");
    expect(decideLiderPoll({ now, state: state({ latched: "hand_check" }) })).toHaveProperty("request");
    expect(decideLiderPoll({ now, state: state({ last_attempt_at: "2026-09-30T15:00:00.000Z" }) })).toHaveProperty("skip");
    expect(decideLiderPoll({ now, state: state({ last_attempt_at: "2026-09-30T14:55:00.000Z" }) })).toHaveProperty("request");
  });

  it("a manual run skips the gap, and the daily-slot clearance, never a rejected clave", () => {
    const now = at("2026-09-30T15:30:00Z");
    expect(decideLiderPoll({ now, state: state({ last_attempt_at: "2026-09-30T15:00:00.000Z" }), manual: true })).toHaveProperty("request");
    expect(decideLiderPoll({ now: at("2026-10-01T01:00:00Z"), state: state(), manual: true })).toHaveProperty("request");
    expect(decideLiderPoll({ now, state: state({ latched: "login_rejected" }), manual: true })).toHaveProperty("skip");
  });

  it("leaves the daily slot to the nightly, which always reads the site; 21:30 reads it", () => {
    expect(decideLiderPoll({ now: at("2026-10-01T01:00:00Z"), state: state() })).toHaveProperty("skip");
    expect(decideLiderPoll({ now: at("2026-10-01T00:44:00Z"), state: state() })).toHaveProperty("request");
    expect(decideLiderPoll({ now: at("2026-10-01T00:30:00Z"), state: state() })).toHaveProperty("request");
  });
});

describe("a left-out bank read says why", () => {
  const fresh = { last_attempt_at: "2026-09-30T14:30:30.000Z", last_success_at: "2026-09-30T14:30:30.000Z" };
  it("names the daily-slot clearance, the gap and the latch", () => {
    // 21:30 Chile on 2026-09-30 is 00:30Z on 2026-10-01.
    expect(decideSantanderBalancePoll({ now: at("2026-10-01T01:00:00Z"), state: { ...fresh, login_latched: false } })).toEqual({
      skip: "the full sources poll starts in 30 min and reads it (clearance 45 min)",
    });
    expect(decideLiderPoll({ now: at("2026-10-01T01:00:00Z"), state: { ...fresh, latched: null } })).toEqual({
      skip: "the full sources poll starts in 30 min and reads it (clearance 45 min)",
    });
    expect(decideLiderPoll({ now: at("2026-09-30T15:30:00Z"), state: { ...fresh, last_attempt_at: "2026-09-30T15:20:00.000Z", latched: null } })).toEqual({
      skip: "the site was tried 10 min ago (gap 35 min)",
    });
    expect(decideSantanderBalancePoll({ now: at("2026-09-30T15:30:00Z"), state: { ...fresh, login_latched: true } })).toEqual({
      skip: "the login is latched off after a credentials rejection or a confirmation step",
    });
  });
});

describe("decideSantanderBalancePoll", () => {
  // 2026-09-30 is UTC−3 in Chile: 22:00 Chile = 01:00Z next day.
  const state = (over: Partial<SantanderState> = {}): SantanderState => ({
    last_attempt_at: "2026-09-30T14:30:30.000Z",
    last_success_at: "2026-09-30T01:01:00.000Z",
    login_latched: false,
    ...over,
  });

  it("polls every hour, before the first report too", () => {
    expect(decideSantanderBalancePoll({ now: at("2026-09-30T15:30:00Z"), state: state() })).toMatchObject({ request: { mode: "balance-poll" } });
    expect(decideSantanderBalancePoll({ now: at("2026-09-30T15:30:00Z"), state: null })).toMatchObject({ request: { mode: "balance-poll" } });
  });

  it("skips a latched login and an attempt minutes ago", () => {
    const now = at("2026-09-30T15:30:00Z");
    expect(decideSantanderBalancePoll({ now, state: state({ login_latched: true }) })).toHaveProperty("skip");
    expect(decideSantanderBalancePoll({ now, state: state({ last_attempt_at: "2026-09-30T15:00:00.000Z" }) })).toHaveProperty("skip");
  });

  it("a manual run skips the gap and the daily-slot clearance, never a latched login", () => {
    expect(decideSantanderBalancePoll({ now: at("2026-09-30T15:30:00Z"), state: state({ last_attempt_at: "2026-09-30T15:00:00.000Z" }), manual: true })).toMatchObject({ request: { mode: "balance-poll" } });
    expect(decideSantanderBalancePoll({ now: at("2026-10-01T01:00:00Z"), state: state(), manual: true })).toMatchObject({ request: { mode: "balance-poll" } });
    expect(decideSantanderBalancePoll({ now: at("2026-09-30T15:30:00Z"), state: state({ login_latched: true }), manual: true })).toHaveProperty("skip");
  });

  it("leaves the daily slot clear: the 21:30 poll reads, a late one near 22:30 does not, none right behind the nightly's own login", () => {
    expect(decideSantanderBalancePoll({ now: at("2026-10-01T00:30:00Z"), state: state() })).toMatchObject({ request: { mode: "balance-poll" } });
    expect(decideSantanderBalancePoll({ now: at("2026-10-01T01:00:00Z"), state: state() })).toHaveProperty("skip");
    const nightly = state({ last_attempt_at: "2026-10-01T01:30:40.000Z" });
    expect(decideSantanderBalancePoll({ now: at("2026-10-01T02:00:00Z"), state: nightly })).toHaveProperty("skip");
    expect(decideSantanderBalancePoll({ now: at("2026-10-01T02:30:00Z"), state: nightly })).toMatchObject({ request: { mode: "balance-poll" } });
  });
});


describe("decideAfcFetch", () => {
  /** 22:00 Chile (UTC−3) of the given day. */
  const nightOf = (ymd: string) => new Date(new Date(`${ymd}T01:00:00Z`).getTime() + 86_400_000);
  it("reads from the 14th of the month after a payroll month until its contribution is in the ledger", () => {
    const pending = { latestSalaryPayslipPeriod: "2026-09", latestContributionPeriod: "2026-04" };
    expect(decideAfcFetch({ now: nightOf("2026-10-13"), ...pending })).toBeNull();
    expect(decideAfcFetch({ now: nightOf("2026-10-14"), ...pending })).toEqual({
      reason: "no AFC contribution for 2026-09 in the ledger yet (payslip on file, window from 2026-10-14)",
      expected_period: "2026-09",
      overdue: false,
    });
    expect(decideAfcFetch({ now: nightOf("2026-10-31"), ...pending })?.overdue).toBe(false);
    const late = decideAfcFetch({ now: nightOf("2026-11-01"), ...pending });
    expect(late?.overdue).toBe(true);
    expect(late?.reason).toMatch(/overdue$/);
    expect(decideAfcFetch({ now: nightOf("2026-10-21"), latestSalaryPayslipPeriod: "2026-09", latestContributionPeriod: "2026-09" })).toBeNull();
    // The contribution never lags the payslips the other way: a ledger ahead of the payslips reads nothing.
    expect(decideAfcFetch({ now: nightOf("2026-10-21"), latestSalaryPayslipPeriod: "2026-08", latestContributionPeriod: "2026-09" })).toBeNull();
  });
  it("reads nothing without a payslip, and crosses the year end", () => {
    expect(decideAfcFetch({ now: nightOf("2026-10-21"), latestSalaryPayslipPeriod: null, latestContributionPeriod: "2026-04" })).toBeNull();
    expect(decideAfcFetch({ now: nightOf("2027-01-13"), latestSalaryPayslipPeriod: "2026-12", latestContributionPeriod: "2026-11" })).toBeNull();
    expect(decideAfcFetch({ now: nightOf("2027-01-14"), latestSalaryPayslipPeriod: "2026-12", latestContributionPeriod: null })?.expected_period).toBe("2026-12");
    expect(decideAfcFetch({ now: nightOf("2027-02-01"), latestSalaryPayslipPeriod: "2026-12", latestContributionPeriod: "2026-11" })?.overdue).toBe(true);
  });
});

describe("decidePayslipsRun", () => {
  // Chile is UTC−3 from 2026-09-06: 22:00 Chile on day D = 01:00Z on D+1.
  const nightOf = (ymd: string) => new Date(new Date(`${ymd}T01:00:00Z`).getTime() + 86_400_000);

  it("reads the portal from the 1st through the 15th while last month's payslip is missing", () => {
    const latest = { period: "2026-09", paired: true };
    expect(decidePayslipsRun({ now: nightOf("2026-11-01"), latest })).toEqual({
      fetch: true,
      reason: "no payslip for 2026-10 yet",
      period: "2026-10",
    });
    expect(decidePayslipsRun({ now: nightOf("2026-11-15"), latest })?.fetch).toBe(true);
    expect(decidePayslipsRun({ now: nightOf("2026-11-16"), latest })).toBeNull();
    expect(decidePayslipsRun({ now: nightOf("2026-11-01"), latest: null })?.fetch).toBe(true);
  });

  it("still asks for the portal's copy when the mailed payslip is already stored", () => {
    const latest = { period: "2026-11", paired: true };
    expect(decidePayslipsRun({ now: nightOf("2026-12-01"), latest })).toEqual({
      fetch: true,
      reason: "the portal's copy of 2026-11 (second reading; skipped once on file)",
      period: "2026-11",
    });
    expect(decidePayslipsRun({ now: nightOf("2026-12-16"), latest })).toBeNull();
  });

  it("reads January's for December across the year", () => {
    expect(decidePayslipsRun({ now: nightOf("2027-01-03"), latest: { period: "2026-11", paired: true } })?.reason).toBe(
      "no payslip for 2026-12 yet"
    );
  });

  it("imports alone while the newest payslip waits for its deposit, then stops", () => {
    expect(decidePayslipsRun({ now: nightOf("2026-10-20"), latest: { period: "2026-09", paired: false } })).toEqual({
      fetch: false,
      reason: "payslip 2026-09 has no deposit paired yet",
      period: null,
    });
    // The mailed payslip of the month, stored on payday before its deposit is paired.
    expect(decidePayslipsRun({ now: nightOf("2026-11-30"), latest: { period: "2026-11", paired: false } })?.fetch).toBe(false);
    expect(decidePayslipsRun({ now: nightOf("2026-10-20"), latest: { period: "2026-09", paired: true } })).toBeNull();
    // An old unpaired payslip (the 2017 ones no deposit pays) never keeps the import running.
    expect(decidePayslipsRun({ now: nightOf("2026-10-20"), latest: { period: "2026-08", paired: false } })).toBeNull();
  });
});

describe("the mortgage lender's quote slot and read", () => {
  // November 2026 is UTC−3 in Chile: 07:00 Chile on the 11th = 10:00Z.
  const SEVEN_ON_11TH = at("2026-11-11T10:00:00Z");
  const DAY_11 = { cuota_day: 11 };

  it("the quote is missing from 07:00 on the 11th until a quote due next month is stored", () => {
    expect(metlifeQuoteMissing(at("2026-11-11T09:59:00Z"), DAY_11, "2026-11-10")).toBe(false);
    expect(metlifeQuoteMissing(SEVEN_ON_11TH, DAY_11, "2026-11-10")).toBe(true);
    expect(metlifeQuoteMissing(at("2026-11-20T15:00:00Z"), DAY_11, null)).toBe(true);
    expect(metlifeQuoteMissing(at("2026-11-20T15:00:00Z"), DAY_11, "2026-12-10")).toBe(false);
    expect(metlifeQuoteMissing(at("2026-11-05T15:00:00Z"), DAY_11, "2026-11-10")).toBe(false);
    // December's cycle is due in January of the next year.
    expect(metlifeQuoteMissing(at("2026-12-11T12:00:00Z"), DAY_11, "2026-12-10")).toBe(true);
    expect(metlifeQuoteMissing(at("2026-12-11T12:00:00Z"), DAY_11, "2027-01-11")).toBe(false);
  });

  it("the extra slot is 07:00 on the 11th only, once due, and only while the quote is missing", () => {
    expect(metlifeQuoteSlotAtOrBefore(at("2026-11-11T09:30:00Z"), DAY_11, null)).toBeNull();
    expect(metlifeQuoteSlotAtOrBefore(at("2026-11-11T10:00:30Z"), DAY_11, null)).toEqual(SEVEN_ON_11TH);
    expect(metlifeQuoteSlotAtOrBefore(at("2026-11-11T10:00:30Z"), DAY_11, "2026-12-10")).toBeNull();
    expect(metlifeQuoteSlotAtOrBefore(at("2026-11-12T10:00:30Z"), DAY_11, null)).toBeNull();
  });

  it("follows the loan's own day: another one, the first of the month, and one a short month lacks", () => {
    const day5 = { cuota_day: 5 };
    expect(metlifeQuoteSlotAtOrBefore(at("2026-11-05T10:30:00Z"), day5, "2026-11-04")).toEqual(at("2026-11-05T10:00:00Z"));
    expect(metlifeQuoteSlotAtOrBefore(SEVEN_ON_11TH, day5, "2026-11-04")).toBeNull();
    expect(metlifeQuoteMissing(SEVEN_ON_11TH, day5, "2026-11-04")).toBe(true);
    // The window crosses the month's end: the cuota can still be paid, so its quote is still asked for.
    expect(metlifeQuoteMissing(at("2026-12-04T15:00:00Z"), day5, "2026-11-04")).toBe(true);
    expect(metlifeQuoteMissing(at("2026-12-04T15:00:00Z"), day5, "2026-12-04")).toBe(false);
    // Due from the 1st, a cuota can be paid until the end of the same month.
    expect(metlifeQuoteMissing(at("2026-11-01T10:00:00Z"), { cuota_day: 1 }, "2026-10-31")).toBe(true);
    expect(metlifeQuoteMissing(at("2026-11-01T10:00:00Z"), { cuota_day: 1 }, "2026-11-30")).toBe(false);
    // November has no 31st: its last day.
    expect(metlifeQuoteSlotAtOrBefore(at("2026-11-30T10:30:00Z"), { cuota_day: 31 }, "2026-11-29")).toEqual(at("2026-11-30T10:00:00Z"));
    expect(metlifeQuoteSlotAtOrBefore(at("2026-11-29T10:30:00Z"), { cuota_day: 31 }, "2026-11-29")).toBeNull();
  });

  it("with no loan on file, reads until something is stated and again once its last due day has passed, with no extra slot", () => {
    const now = at("2026-11-20T15:00:00Z");
    expect(metlifeQuoteMissing(now, { stated_until: null }, null)).toBe(true);
    expect(metlifeQuoteMissing(now, { stated_until: "2026-12-10" }, "2026-12-10")).toBe(false);
    expect(metlifeQuoteMissing(now, { stated_until: "2026-11-19" }, null)).toBe(true);
    expect(metlifeQuoteSlotAtOrBefore(SEVEN_ON_11TH, { stated_until: null }, null)).toBeNull();
  });

  it("decideIngestRun queues an hourly for the 07:00 slot, then the :30 grid takes over", () => {
    const base = {
      lastNightlySlot: at("2026-11-11T01:30:00Z"),
      lastDailyRunAt: at("2026-11-11T01:50:00Z"),
      lastHourlySlot: at("2026-11-11T09:30:00Z"),
    };
    const now = at("2026-11-11T10:00:30Z");
    expect(decideIngestRun({ ...base, now, extraHourlySlot: metlifeQuoteSlotAtOrBefore(now, DAY_11, null) })).toMatchObject({
      action: "request",
      kind: "hourly",
      slot: SEVEN_ON_11TH,
    });
    // Answered: nothing until 07:30.
    expect(decideIngestRun({ ...base, now, lastHourlySlot: SEVEN_ON_11TH, extraHourlySlot: SEVEN_ON_11TH })).toEqual({ action: "idle" });
    const later = at("2026-11-11T10:31:00Z");
    expect(decideIngestRun({ ...base, now: later, lastHourlySlot: SEVEN_ON_11TH, extraHourlySlot: SEVEN_ON_11TH })).toMatchObject({
      action: "request",
      slot: at("2026-11-11T10:30:00Z"),
    });
  });

  const read = (over: Partial<Parameters<typeof decideMetlifeRead>[0]>) =>
    decideMetlifeRead({
      now: at("2026-11-11T10:00:30Z"),
      quoteDays: DAY_11,
      latestQuoteDueOn: "2026-11-10",
      ledgerLastDueMonth: "2026-11",
      receipts: [],
      lastReadRequestedAt: null,
      ...over,
    });

  it("reads for the quote while it is missing, never within an hour of the last read, never without a loan", () => {
    expect(read({})).toMatchObject({ mode: "quote" });
    expect(read({ latestQuoteDueOn: "2026-12-10" })).toBeNull();
    expect(read({ lastReadRequestedAt: at("2026-11-11T09:30:00Z") })).toBeNull();
    expect(read({ lastReadRequestedAt: at("2026-11-11T08:59:00Z") })).toMatchObject({ mode: "quote" });
    expect(read({ quoteDays: null })).toBeNull();
    // Paid before its quote was read: the portal has none to give, to the end of the window.
    for (const now of [at("2026-11-25T15:00:00Z"), at("2026-12-05T15:00:00Z")]) {
      expect(read({ now })).toMatchObject({ mode: "quote" });
      expect(read({ now, ledgerLastDueMonth: "2026-12" })).toBeNull();
    }
  });

  it("reads the posted cuota while a recent receipt names a cuota the ledger lacks, any day", () => {
    const now = at("2026-11-25T15:00:00Z");
    const receipt = { due_on: "2026-12-10", paid_on: "2026-11-24" };
    expect(read({ now, latestQuoteDueOn: "2026-12-10", receipts: [receipt] })).toMatchObject({ mode: "posted" });
    // The ledger has it: nothing.
    expect(read({ now, latestQuoteDueOn: "2026-12-10", ledgerLastDueMonth: "2026-12", receipts: [receipt] })).toBeNull();
    // An old receipt no longer asks.
    expect(read({ now: at("2026-12-09T15:00:00Z"), latestQuoteDueOn: "2026-12-10", receipts: [receipt] })).toBeNull();
  });
});

describe("decideSantanderPromosRead", () => {
  // December is UTC−3 in Chile: 07:00 Chile = 10:00Z.
  const base = { lastCleanReadAt: at("2026-12-14T10:31:00Z"), lastFailedReadAt: null, latestValidUntil: "2026-12-31" };
  const decide = (now: string, over: Partial<Parameters<typeof decideSantanderPromosRead>[0]> = {}) => decideSantanderPromosRead({ now: at(now), ...base, ...over });

  it("reads once a Chile day, the first poll from 07:00", () => {
    expect(decide("2026-12-15T09:30:00Z")).toEqual({ skip: "the day's read is from 07:00 Chile (last read 2026-12-14 07:31)" });
    expect(decide("2026-12-15T10:30:00Z")).toEqual({ request: { reason: "the day's read (last read 2026-12-14 07:31 Chile)" } });
    expect(decide("2026-12-15T11:30:00Z", { lastCleanReadAt: at("2026-12-15T10:31:00Z") })).toEqual({
      skip: "read at 2026-12-15 07:31 Chile; next read tomorrow from 07:00",
    });
    // 23:30 Chile is still the read's day; 00:30 is the next day, before 07:00.
    expect(decide("2026-12-16T02:30:00Z", { lastCleanReadAt: at("2026-12-15T10:31:00Z") })).toHaveProperty("skip");
    expect(decide("2026-12-16T03:30:00Z", { lastCleanReadAt: at("2026-12-15T10:31:00Z") })).toHaveProperty("skip");
  });

  it("a machine asleep at 07:00 reads at the first poll after it", () => {
    expect(decide("2026-12-15T16:30:00Z")).toHaveProperty("request");
  });

  it("reads with no clean read on record, at any hour", () => {
    expect(decide("2026-12-15T05:30:00Z", { lastCleanReadAt: null, latestValidUntil: null })).toEqual({ request: { reason: "no clean read of the page on record" } });
  });

  it("reads the first poll after the stored promotion's last day, whatever the hour, then once a day again", () => {
    const ended = { latestValidUntil: "2026-12-14", lastCleanReadAt: at("2026-12-14T10:31:00Z") };
    expect(decide("2026-12-15T03:30:00Z", ended)).toEqual({ request: { reason: "the promotion ending 2026-12-14 has ended: reading for the next one" } });
    // Read after it ended: the daily rule again.
    expect(decide("2026-12-15T04:30:00Z", { ...ended, lastCleanReadAt: at("2026-12-15T03:31:00Z") })).toHaveProperty("skip");
    // A promotion that ended weeks ago, read 2 h ago: no read.
    expect(decide("2026-12-15T12:30:00Z", { latestValidUntil: "2026-11-20", lastCleanReadAt: at("2026-12-15T10:31:00Z") })).toHaveProperty("skip");
  });

  it("waits the retry gap after a failed read, and ignores a failure older than the last clean read", () => {
    expect(decide("2026-12-15T11:30:00Z", { lastFailedReadAt: at("2026-12-15T10:31:00Z") })).toEqual({
      skip: "the last read failed 59 min ago (retry gap 170 min)",
    });
    expect(decide("2026-12-15T13:30:00Z", { lastFailedReadAt: at("2026-12-15T10:31:00Z") })).toHaveProperty("request");
    expect(decide("2026-12-15T10:30:00Z", { lastFailedReadAt: at("2026-12-14T09:31:00Z") })).toHaveProperty("request");
    expect(decide("2026-12-15T03:30:00Z", { lastCleanReadAt: null, lastFailedReadAt: at("2026-12-15T02:31:00Z") })).toHaveProperty("skip");
  });

  it("a manual run reads it", () => {
    expect(decide("2026-12-15T11:30:00Z", { manual: true, lastCleanReadAt: at("2026-12-15T10:31:00Z"), lastFailedReadAt: at("2026-12-15T11:00:00Z") })).toHaveProperty("request");
  });
});

describe("nextIngestSlotsAfter", () => {
  it("skips the daily slot for the next hourly poll", () => {
    // 21:45 Chile in winter (UTC−4): the next hourly is 23:30, the daily 22:30.
    const next = nextIngestSlotsAfter(new Date("2026-06-11T01:45:00Z"));
    expect(next.hourly.toISOString()).toBe("2026-06-11T03:30:00.000Z");
    expect(next.nightly.toISOString()).toBe("2026-06-11T02:30:00.000Z");
    expect(nextIngestSlotsAfter(new Date("2026-06-11T00:45:00Z")).hourly.toISOString()).toBe("2026-06-11T01:30:00.000Z");
  });
});
