/**
 * The holiday calendars (`calendar.holidays`, docs/holiday-calendars-plan.md): per calendar, the
 * window of years the read names is replaced whole by its days in one transaction, and
 * `holiday_calendars` takes the window's end as its coverage. Rows outside the window stay. Every
 * date added, removed or re-keyed is listed in one keyless notification; the reference page's
 * monthly reading of Chile's public holidays (when sent) is compared with the stored days after the
 * write, a difference is one more notification and never a change.
 */
import type { HolidayCalendarsApplyDetails, HolidayCalendarsPayload } from "nw-tracker-contracts";
import { db } from "../db.js";
import { insertAppMessage } from "../appMessages.js";

type Row = { date: string; key: string; bank_only: number };

export function applyHolidayCalendars(p: HolidayCalendarsPayload): HolidayCalendarsApplyDetails {
  const changes: HolidayCalendarsApplyDetails["changes"] = [];
  for (const c of p.calendars) {
    const first = `${c.from_year}-01-01`;
    const last = `${c.through_year}-12-31`;
    const seen = new Set<string>();
    for (const d of c.days) {
      if (d.date < first || d.date > last) throw new Error(`calendar.holidays: ${c.calendar} ${d.date} is outside ${c.from_year}–${c.through_year}`);
      if (seen.has(d.date)) throw new Error(`calendar.holidays: ${c.calendar} lists ${d.date} twice`);
      seen.add(d.date);
    }
    const before = new Map(
      (db.prepare(`SELECT date, key, bank_only FROM holidays WHERE calendar = ? AND date BETWEEN ? AND ?`).all(c.calendar, first, last) as Row[]).map((r) => [r.date, r])
    );
    const added = c.days.filter((d) => !before.has(d.date)).map((d) => d.date);
    const removed = [...before.keys()].filter((date) => !seen.has(date));
    const rekeyed = c.days.filter((d) => {
      const b = before.get(d.date);
      return b != null && (b.key !== d.key || (b.bank_only === 1) !== d.bank_only);
    }).map((d) => d.date);
    const now = new Date(p.read_at).toISOString();
    const source = `holidays ${p.library_version}`;
    db.transaction(() => {
      const existing = db.prepare(`SELECT covered_from_year, covered_through_year FROM holiday_calendars WHERE code = ?`).get(c.calendar) as
        | { covered_from_year: number; covered_through_year: number }
        | undefined;
      if (existing == null) {
        db.prepare(`INSERT INTO holiday_calendars (code, covered_from_year, covered_through_year, source, refreshed_at) VALUES (?, ?, ?, ?, ?)`).run(c.calendar, c.from_year, c.through_year, source, now);
      } else if (added.length || removed.length || rekeyed.length || existing.covered_from_year !== c.from_year || existing.covered_through_year !== c.through_year) {
        db.prepare(`UPDATE holiday_calendars SET covered_from_year = ?, covered_through_year = ?, source = ?, refreshed_at = ? WHERE code = ?`).run(c.from_year, c.through_year, source, now, c.calendar);
      } else {
        // Nothing changed: refreshed_at is the only column that moves, and it is not worth a write-log entry.
      }
      const del = db.prepare(`DELETE FROM holidays WHERE calendar = ? AND date = ?`);
      for (const date of removed) del.run(c.calendar, date);
      const upsert = db.prepare(
        `INSERT INTO holidays (calendar, date, key, bank_only) VALUES (?, ?, ?, ?)
         ON CONFLICT (calendar, date) DO UPDATE SET key = excluded.key, bank_only = excluded.bank_only WHERE key IS NOT excluded.key OR bank_only IS NOT excluded.bank_only`
      );
      for (const d of c.days) upsert.run(c.calendar, d.date, d.key, d.bank_only ? 1 : 0);
    })();
    if (added.length || removed.length || rekeyed.length) changes.push({ calendar: c.calendar, added, removed, rekeyed });
  }

  if (changes.length) {
    const line = (c: (typeof changes)[number]) =>
      [c.added.length ? `+${c.added.join(" +")}` : "", c.removed.length ? `-${c.removed.join(" -")}` : "", c.rekeyed.length ? `renamed ${c.rekeyed.join(" ")}` : ""].filter(Boolean).join(" ");
    insertAppMessage("notification", "Holiday calendar changed", changes.map((c) => `${c.calendar}: ${line(c)}`).join("\n"));
  }

  let differences: number | null = null;
  if (p.monthly_check) {
    differences = 0;
    const stored = db.prepare(`SELECT date FROM holidays WHERE calendar = 'chile' AND bank_only = 0 AND date BETWEEN ? AND ?`);
    const lines: string[] = [];
    for (const y of p.monthly_check.years) {
      if (y.dates == null) {
        lines.push(`${y.year}: the reference page could not be read${y.error ? ` (${y.error})` : ""}`);
        differences += 1;
        continue;
      }
      const mine = new Set((stored.all(`${y.year}-01-01`, `${y.year}-12-31`) as { date: string }[]).map((r) => r.date));
      const theirs = new Set(y.dates);
      const onlyMine = [...mine].filter((d) => !theirs.has(d));
      const onlyTheirs = [...theirs].filter((d) => !mine.has(d));
      if (onlyMine.length || onlyTheirs.length) {
        differences += onlyMine.length + onlyTheirs.length;
        lines.push(`${y.year}: only in the library ${onlyMine.join(" ") || "—"}; only on the reference page ${onlyTheirs.join(" ") || "—"}`);
      }
    }
    if (lines.length) insertAppMessage("notification", "Holiday check against feriados.cl", lines.join("\n"));
  }
  return { changes, check_differences: differences };
}
