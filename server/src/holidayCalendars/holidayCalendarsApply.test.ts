import { holidayCalendarsKind, type HolidayCalendarsApplyDetails, type HolidayCalendarsPayload } from "nw-tracker-contracts";
import { afterAll, describe, expect, it } from "vitest";
import { db } from "../db.js";
import { receiveIngest } from "../ingestHandlers.js";
import { holidayCheckConditionKey } from "./holidayCalendarsApply.js";
import { chileHolidayKey, isChileBankHoliday } from "../marketHolidays.js";

/** `calendar.holidays` (`holidayCalendarsApply.ts`): a far-future window, the calendars' own rows put back afterwards. */
const saved = db.prepare(`SELECT * FROM holiday_calendars WHERE code = 'chile'`).get() as Record<string, unknown>;
let seq = 0;

const payload = (days: { date: string; key: string; bank_only?: boolean }[], check: HolidayCalendarsPayload["monthly_check"] = null): HolidayCalendarsPayload => ({
  read_at: "2096-01-01T00:00:00.000Z",
  library_version: "0.0.0-vitest",
  calendars: [{ calendar: "chile", from_year: 2090, through_year: 2091, days: days.map((d) => ({ bank_only: false, ...d })) }],
  monthly_check: check,
});

function send(p: HolidayCalendarsPayload): HolidayCalendarsApplyDetails {
  const result = receiveIngest("calendar.holidays", p, { source: { channel: "api", ref: `<vitest-holidays-${++seq}>` } });
  expect(result.status).toBe("applied");
  return result.details as HolidayCalendarsApplyDetails;
}

afterAll(() => {
  db.prepare(`DELETE FROM holidays WHERE calendar = 'chile' AND date >= '2090-01-01'`).run();
  db.prepare(`UPDATE holiday_calendars SET covered_from_year = ?, covered_through_year = ?, source = ?, refreshed_at = ? WHERE code = 'chile'`).run(
    saved.covered_from_year,
    saved.covered_through_year,
    saved.source,
    saved.refreshed_at
  );
  db.prepare(`DELETE FROM app_messages WHERE title IN ('Holiday calendar changed', 'Holiday check against feriados.cl') AND body LIKE '%209%'`).run();
  db.prepare(`DELETE FROM app_messages WHERE condition_key LIKE 'holiday-check:209%'`).run();
});

/** The year's notifications, oldest first: body and whether still open. */
const checkMessages = (year: number) =>
  (db.prepare(`SELECT body, resolved_at IS NULL AS open FROM app_messages WHERE condition_key = ? ORDER BY id`).all(holidayCheckConditionKey(year)) as { body: string; open: number }[]).map(
    (r) => ({ body: r.body, open: r.open === 1 })
  );
const check = (years: NonNullable<HolidayCalendarsPayload["monthly_check"]>["years"]): HolidayCalendarsPayload["monthly_check"] => ({
  source_url_base: "https://reference.vitest.test",
  years,
});

describe("calendar.holidays", () => {
  it("replaces the window's days, lists what changed and moves the coverage", () => {
    const first = send(payload([{ date: "2090-01-01", key: "new_year" }, { date: "2090-12-31", key: "bank_holiday", bank_only: true }]));
    expect(first.changes).toEqual([{ calendar: "chile", added: ["2090-01-01", "2090-12-31"], removed: [], rekeyed: [] }]);
    expect(chileHolidayKey("2090-01-01")).toBe("new_year");
    expect(chileHolidayKey("2090-12-31")).toBeNull();
    expect(isChileBankHoliday("2090-12-31")).toBe(true);
    const second = send(payload([{ date: "2090-01-01", key: "christmas" }, { date: "2091-05-01", key: "labour_day" }]));
    expect(second.changes).toEqual([{ calendar: "chile", added: ["2091-05-01"], removed: ["2090-12-31"], rekeyed: ["2090-01-01"] }]);
    expect(send(payload([{ date: "2090-01-01", key: "christmas" }, { date: "2091-05-01", key: "labour_day" }])).changes).toEqual([]);
    expect(db.prepare(`SELECT covered_through_year FROM holiday_calendars WHERE code = 'chile'`).get()).toEqual({ covered_through_year: 2091 });
  });

  it("refuses an unknown key, a day outside its window and a repeated day", () => {
    expect(() => holidayCalendarsKind.payload.parse(payload([{ date: "2090-03-03", key: "made_up" }]))).toThrow(/unknown holiday key/);
    expect(() => send(payload([{ date: "2095-03-03", key: "new_year" }]))).toThrow(/outside 2090/);
    expect(() => send(payload([{ date: "2090-03-03", key: "new_year" }, { date: "2090-03-03", key: "christmas" }]))).toThrow(/twice/);
  });

  it("keeps each year's difference open until a reading of that year agrees, and leaves the rest of the calendar alone", () => {
    const before = db.prepare(`SELECT count(*) AS n FROM holidays WHERE calendar = 'chile' AND date < '2090-01-01'`).get() as { n: number };
    const days = [{ date: "2090-01-01", key: "new_year" }];
    const d = send(
      payload(days, check([
        { year: 2090, dates: ["2090-01-01", "2090-05-01"], error: null },
        { year: 2091, dates: null, error: "HTTP 503" },
      ]))
    );
    expect(d.check_differences).toBe(2);
    expect(checkMessages(2090)).toEqual([{ body: "2090: only in the library —; only on the reference page 2090-05-01", open: true }]);
    expect(checkMessages(2091)).toEqual([{ body: "2091: the reference page could not be read (HTTP 503)", open: true }]);
    expect((db.prepare(`SELECT count(*) AS n FROM holidays WHERE calendar = 'chile' AND date < '2090-01-01'`).get() as { n: number }).n).toBe(before.n);

    // The same finding again raises nothing; 2091 now agrees and resolves.
    send(payload(days, check([
      { year: 2090, dates: ["2090-01-01", "2090-05-01"], error: null },
      { year: 2091, dates: [], error: null },
    ])));
    expect(checkMessages(2090)).toEqual([{ body: "2090: only in the library —; only on the reference page 2090-05-01", open: true }]);
    expect(checkMessages(2091)).toEqual([{ body: "2091: the reference page could not be read (HTTP 503)", open: false }]);

    // A changed finding is notified again under the same key.
    send(payload(days, check([{ year: 2090, dates: ["2090-01-01", "2090-06-01"], error: null }])));
    expect(checkMessages(2090).map((m) => m.body)).toEqual([
      "2090: only in the library —; only on the reference page 2090-05-01",
      "2090: only in the library —; only on the reference page 2090-06-01",
    ]);

    // A year the check no longer reads is resolved.
    send(payload(days, check([{ year: 2091, dates: [], error: null }])));
    expect(checkMessages(2090).every((m) => !m.open)).toBe(true);
  });
});
