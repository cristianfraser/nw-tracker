#!/usr/bin/env python3
"""Holiday calendars from the maintained `holidays` library (docs/holiday-calendars-plan.md).

  python/.venv/bin/python python/holiday_calendars.py --from-year=2015 --through-year=2030

Prints one JSON object: the library version and, per calendar (Chile: public + bank days; NYSE),
every holiday of the window with the library's English name — or, for Chile's election days (which
the library lacks), the committed list `ingest/data/chileElectionDays.json`'s key. Naming holidays
for the app (name -> key) is the caller's job and fails on an unknown name. Needs holidays >= 0.110
(Python >= 3.11): older releases lack 31 December's bank holiday.
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

MIN_LIBRARY_VERSION = (0, 110)  # keep equal to the holidays pin in pyproject.toml
# The exit status of «the package is not installed» (`ingest/src/holidays/libraryRead.ts` reads it).
MISSING_PACKAGE_EXIT = 3
ELECTION_DAYS = Path(__file__).resolve().parents[1] / "data" / "chileElectionDays.json"


def load_election_days() -> list[dict]:
    raw = json.loads(ELECTION_DAYS.read_text(encoding="utf-8"))
    days = raw["days"]
    seen = set()
    for d in days:
        if d["date"] in seen:
            raise SystemExit(f"{ELECTION_DAYS}: {d['date']} listed twice")
        seen.add(d["date"])
    return days


def build(holidays_module, from_year: int, through_year: int) -> dict:
    years = range(from_year, through_year + 1)
    chile_public = holidays_module.country_holidays("CL", years=years, categories=("public",), language="en_US")
    chile_all = holidays_module.country_holidays("CL", years=years, categories=("public", "bank"), language="en_US")
    chile = []
    for d, name in sorted(chile_all.items()):
        chile.append({"date": d.isoformat(), "name": name, "bank_only": d not in chile_public})
    library_dates = {c["date"] for c in chile}
    for e in load_election_days():
        if not (from_year <= int(e["date"][:4]) <= through_year):
            continue
        if e["date"] in library_dates:
            raise SystemExit(f"{e['date']}: the library lists it now; remove it from {ELECTION_DAYS.name}")
        chile.append({"date": e["date"], "key": e["key"], "bank_only": False})
    chile.sort(key=lambda c: c["date"])
    nyse = holidays_module.financial_holidays("NYSE", years=years, language="en_US")
    return {
        "library_version": holidays_module.__version__,
        "calendars": [
            {"calendar": "chile", "from_year": from_year, "through_year": through_year, "days": chile},
            {
                "calendar": "nyse",
                "from_year": from_year,
                "through_year": through_year,
                "days": [{"date": d.isoformat(), "name": n, "bank_only": False} for d, n in sorted(nyse.items())],
            },
        ],
    }


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--from-year", type=int, required=True)
    ap.add_argument("--through-year", type=int, required=True)
    args = ap.parse_args()
    if sys.version_info < (3, 11):
        raise SystemExit("holiday_calendars.py needs Python 3.11 or newer (holidays >= 0.110)")
    try:
        import holidays
    except ImportError:
        print(
            "the `holidays` library is not installed for this Python; install it with "
            "`cd ingest/python && uv sync --frozen`",
            file=sys.stderr,
        )
        raise SystemExit(MISSING_PACKAGE_EXIT)
    if tuple(int(p) for p in holidays.__version__.split(".")[:2]) < MIN_LIBRARY_VERSION:
        raise SystemExit(
            f"holidays {holidays.__version__} is too old (needs >= {MIN_LIBRARY_VERSION[0]}.{MIN_LIBRARY_VERSION[1]}: older releases lack 31 December's bank holiday); "
            f"upgrade it with a newer pin in ingest/python/pyproject.toml and `uv lock && uv sync --frozen`"
        )

    json.dump(build(holidays, args.from_year, args.through_year), sys.stdout, ensure_ascii=False)
    sys.stdout.write("\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
