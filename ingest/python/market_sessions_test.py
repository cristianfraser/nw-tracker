#!/usr/bin/env python3
"""The market sessions script's compact output — skipped where exchange_calendars is not installed."""
import datetime as dt
import unittest

try:
    import exchange_calendars as xcals
except Exception:  # not installed for this interpreter
    xcals = None

import market_sessions


@unittest.skipIf(xcals is None, "exchange_calendars not available")
class MarketSessionsTest(unittest.TestCase):
    def build(self, code, first, last):
        out = market_sessions.build(xcals, [code], dt.date.fromisoformat(first), dt.date.fromisoformat(last))
        return out["calendars"][0]

    def test_nyse_early_close_and_holiday(self):
        c = self.build("XNYS", "2026-11-01", "2026-11-30")
        self.assertEqual(c["time_zone"], "America/New_York")
        self.assertEqual(c["eras"], [{"from": "2026-11-02", "open": "09:30", "close": "16:00", "break_start": None, "break_end": None}])
        self.assertIn("2026-11-26", c["closed"])
        self.assertEqual(c["special"]["2026-11-27"], ["09:30", "13:00", None, None])

    def test_london_half_day(self):
        c = self.build("XLON", "2026-12-01", "2026-12-31")
        self.assertEqual(c["special"]["2026-12-24"], ["08:00", "12:30", None, None])
        self.assertEqual(set(c["closed"]), {"2026-12-25", "2026-12-28"})

    def test_tokyo_lunch_break_and_its_new_close(self):
        c = self.build("XTKS", "2024-10-01", "2024-12-31")
        self.assertEqual([(e["from"], e["close"], e["break_start"], e["break_end"]) for e in c["eras"]], [("2024-10-01", "15:00", "11:30", "12:30"), ("2024-11-01", "15:30", "11:30", "12:30")])
        self.assertEqual(c["special"], {"2024-11-01": ["09:00", "15:00", "11:30", "12:30"]})

    def test_hong_kong_half_day_has_no_break(self):
        c = self.build("XHKG", "2026-12-01", "2026-12-31")
        self.assertEqual(c["special"]["2026-12-24"], ["09:30", "12:00", None, None])


if __name__ == "__main__":
    unittest.main()
