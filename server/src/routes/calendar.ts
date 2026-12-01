/** The calendar (`calendar/calendarPayload.ts`): what is coming up, by date. */
import type express from "express";
import { chileCalendarTodayYmd } from "../chileDate.js";
import { requestDisplayUnit } from "../displayUnits.js";
import { InputError } from "../inputError.js";
import { buildCalendarPayload, CALENDAR_DEFAULT_MONTHS } from "../calendar/calendarPayload.js";

export function registerCalendarRoutes(app: express.Express): void {
  // `?unit=&from=YYYY-MM&months=1..12`; default the current month and the «Próximos pagos» horizon.
  app.get("/api/calendar", (req, res) => {
    const unit = requestDisplayUnit(req.query, { surface: "/api/calendar" });
    const from = req.query.from == null ? chileCalendarTodayYmd().slice(0, 7) : String(req.query.from);
    const monthsRaw = req.query.months == null ? String(CALENDAR_DEFAULT_MONTHS) : String(req.query.months);
    if (!/^\d+$/.test(monthsRaw)) throw new InputError(`months must be a whole number, got ${monthsRaw}`);
    res.json(buildCalendarPayload(unit, from, Number(monthsRaw)));
  });
}
