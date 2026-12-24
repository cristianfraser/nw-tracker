#!/usr/bin/env python3
"""The holiday script's output shape — skipped where the library (Python >= 3.10) is not installed."""
import sys
import unittest

try:
    import holidays  # noqa: F401
except Exception:  # not installed for this interpreter
    holidays = None

import holiday_calendars


@unittest.skipIf(holidays is None or sys.version_info < (3, 10), "holidays library not available")
class HolidayCalendarsTest(unittest.TestCase):
    def test_chile_bank_day_and_election_days(self):
        out = holiday_calendars.build(holidays, 2025, 2026)
        chile = {d["date"]: d for d in next(c for c in out["calendars"] if c["calendar"] == "chile")["days"]}
        self.assertTrue(chile["2026-12-31"]["bank_only"])
        self.assertFalse(chile["2026-12-25"]["bank_only"])
        self.assertEqual(chile["2025-12-14"]["key"], "election_day")

    def test_nyse_has_names(self):
        out = holiday_calendars.build(holidays, 2025, 2025)
        nyse = next(c for c in out["calendars"] if c["calendar"] == "nyse")["days"]
        self.assertIn("2025-07-04", {d["date"] for d in nyse})
        self.assertTrue(all("name" in d for d in nyse))


class MissingPackageTest(unittest.TestCase):
    def test_a_missing_library_exits_with_the_setup_status(self):
        from unittest import mock

        argv = ["holiday_calendars.py", "--from-year=2026", "--through-year=2026"]
        # None in sys.modules makes the import raise ImportError, as an environment without the package does.
        with mock.patch.dict(sys.modules, {"holidays": None}), mock.patch.object(sys, "argv", argv):
            with self.assertRaises(SystemExit) as raised:
                holiday_calendars.main()
        self.assertEqual(raised.exception.code, holiday_calendars.MISSING_PACKAGE_EXIT)


if __name__ == "__main__":
    unittest.main()
