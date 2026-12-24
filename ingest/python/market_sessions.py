#!/usr/bin/env python3
"""Exchange sessions from the maintained `exchange_calendars` library (docs/history/market-data-model-plan.md).

  python/.venv/bin/python python/market_sessions.py --from=2015-01-01 --through=2030-12-31 XNYS XLON

Prints one JSON object: the library version and, per calendar code, its sessions in the exchange's
own local time, compactly: its eras (from a day on, the usual open, close and lunch break: Tokyo
closes at 15:30 from November 2024), the weekdays it is closed, the sessions whose times differ
from their era's (early closes, late opens) and any weekend session.
The same object is the `calendar.sessions` payload and, written to
`server/src/marketCalendars/sessionsSeed.json`, the seed a fresh database gets.
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import sys
from collections import Counter
from zoneinfo import ZoneInfo

MIN_LIBRARY_VERSION = (4, 13)  # keep equal to the exchange_calendars pin in pyproject.toml
# The exit status of «the package is not installed» (`ingest/src/holidays/libraryRead.ts` reads it).
MISSING_PACKAGE_EXIT = 3


def hhmm(ts, tz: ZoneInfo) -> str | None:
    """A UTC timestamp (pandas, possibly NaT) as local HH:MM."""
    if ts is None or ts != ts:  # NaT compares unequal to itself
        return None
    local = ts.to_pydatetime().astimezone(tz)
    return f"{local.hour:02d}:{local.minute:02d}"


def build_eras(weekday_rows: list) -> list:
    """Runs of calendar months whose most common session times agree; each era starts on its first session."""
    by_month: dict = {}
    for d, t in weekday_rows:
        by_month.setdefault((d.year, d.month), []).append((d, t))
    eras: list = []
    for key in sorted(by_month):
        days = by_month[key]
        usual = Counter(t for _, t in days).most_common(1)[0][0]
        if not eras or eras[-1][1] != usual:
            eras.append((days[0][0], usual))
    return eras


def era_times(eras: list, day: dt.date):
    times = None
    for start, t in eras:
        if start <= day:
            times = t
    if times is None:
        raise SystemExit(f"{day} is before the first era")
    return times


def build_calendar(xcals, code: str, first: dt.date, last: dt.date) -> dict:
    cal = xcals.get_calendar(code, start=first.isoformat(), end=last.isoformat())
    tz = ZoneInfo(str(cal.tz))
    sched = cal.schedule.loc[first.isoformat() : last.isoformat()]
    rows = []
    for session, r in sched.iterrows():
        day = session.date()
        times = (hhmm(r["open"], tz), hhmm(r["close"], tz), hhmm(r.get("break_start"), tz), hhmm(r.get("break_end"), tz))
        if times[0] is None or times[1] is None:
            raise SystemExit(f"{code} {day}: a session without an open or a close")
        if (times[2] is None) != (times[3] is None):
            raise SystemExit(f"{code} {day}: a lunch break with one end")
        rows.append((day, times))
    if not rows:
        raise SystemExit(f"{code}: no session between {first} and {last}")
    eras = build_eras([(d, t) for d, t in rows if d.weekday() < 5])
    session_days = {d for d, _ in rows}
    closed = []
    d = first
    while d <= last:
        if d.weekday() < 5 and d not in session_days:
            closed.append(d.isoformat())
        d += dt.timedelta(days=1)
    special = {d.isoformat(): list(t) for d, t in rows if d.weekday() < 5 and t != era_times(eras, d)}
    weekend = {d.isoformat(): list(t) for d, t in rows if d.weekday() >= 5}
    return {
        "calendar_code": code,
        "time_zone": str(cal.tz),
        "from": first.isoformat(),
        "through": last.isoformat(),
        "eras": [{"from": f.isoformat(), "open": t[0], "close": t[1], "break_start": t[2], "break_end": t[3]} for f, t in eras],
        "closed": closed,
        "special": special,
        "weekend": weekend,
    }


def build(xcals, codes: list[str], first: dt.date, last: dt.date) -> dict:
    return {
        "library_version": xcals.__version__,
        "calendars": [build_calendar(xcals, code, first, last) for code in codes],
    }


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--from", dest="first", required=True)
    parser.add_argument("--through", dest="last", required=True)
    parser.add_argument("codes", nargs="+")
    args = parser.parse_args()
    try:
        import exchange_calendars as xcals
    except ImportError:
        print(
            "the `exchange_calendars` library is not installed for this Python; install it with "
            "`cd ingest/python && uv sync --frozen`",
            file=sys.stderr,
        )
        raise SystemExit(MISSING_PACKAGE_EXIT)

    version = tuple(int(p) for p in xcals.__version__.split(".")[:2])
    if version < MIN_LIBRARY_VERSION:
        raise SystemExit(f"exchange_calendars {xcals.__version__} is older than {MIN_LIBRARY_VERSION}")
    first = dt.date.fromisoformat(args.first)
    last = dt.date.fromisoformat(args.last)
    if last < first:
        raise SystemExit(f"--through {last} is before --from {first}")
    json.dump(build(xcals, args.codes, first, last), sys.stdout, indent=1, sort_keys=True)
    sys.stdout.write("\n")


if __name__ == "__main__":
    main()
