#!/usr/bin/env python3
"""The deposit certificate's parser over a synthetic PDF of the bank's layout.

  ingest/python/.venv/bin/python ingest/python/term_deposit_certificate_test.py
"""
from __future__ import annotations

import contextlib
import io
import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import term_deposit_certificate as cert  # noqa: E402
from shared_schema import load_schema, validate  # noqa: E402
from term_deposit_certificate_fixture import RENEWED, TWO_IN_A_MONTH, write_certificate  # noqa: E402


class CertificateTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.path = Path(self._tmp.name) / "c.pdf"

    def read(self, *args, **kwargs) -> dict:
        return cert.read_certificate(write_certificate(self.path, *args, **kwargs))

    def test_each_renewal_is_a_row_of_the_same_deposit(self) -> None:
        c = self.read()
        self.assertEqual((c["year"], c["number"]), (2023, "7000001"))
        self.assertEqual([(r["document_number"], r["start_on"], r["end_on"]) for r in c["rows"]], [
            ("099900000001", "2023-10-02", "2023-11-02"),
            ("099900000001", "2023-11-02", "2023-12-04"),
        ])
        self.assertEqual(c["rows"][1], {
            "currency": "clp", "document_number": "099900000001", "start_on": "2023-11-02", "end_on": "2023-12-04",
            "principal": 1_005_000, "payout": 1_010_500, "interest": 5_500, "real_interest": -700, "origin": "03",
        })

    def test_the_totals_as_earned_and_updated_to_december(self) -> None:
        self.assertEqual(self.read()["totals"], {"real_positive": 1_200, "real_negative": 700, "adjusted_positive": 1_208, "adjusted_negative": 700})

    def test_a_month_is_rounded_as_a_whole_not_row_by_row(self) -> None:
        c = self.read(TWO_IN_A_MONTH, total="666", positive="666", negative="0", adjusted_positive="671", adjusted_negative="0", months={11: {0: "666", 6: "671"}})
        self.assertEqual(c["totals"]["adjusted_positive"], 671)

    def test_a_table_that_runs_over_two_pages(self) -> None:
        self.assertEqual(self.read(rows_per_page=1)["rows"], self.read()["rows"])

    def test_refuses_what_does_not_add_up(self) -> None:
        off = (*RENEWED[0][:6], "5.001,00", *RENEWED[0][7:])
        for kwargs, why in (
            ({"total": "501"}, "printed total"),
            ({"positive": "1.300", "negative": "800"}, "totals of the summary page"),
            ({"adjusted_positive": "1.209"}, "totals of the summary page"),
            ({"factors": {11: "1,017"}}, "not its factor's in Noviembre"),
            ({"months": {11: {0: "1.200", 6: "1.208"}}}, "summary page in Diciembre"),
            ({"factors": {11: "1.007"}}, "no factor for Noviembre"),
            ({"year": 2024}, "not paid in 2024"),
            ({"rows": [off, RENEWED[1]]}, "difference of its amounts"),
        ):
            with self.subTest(why), self.assertRaisesRegex(cert.CertificateError, why):
                self.read(**kwargs)

    def test_refuses_a_line_it_cannot_read_and_another_currency(self) -> None:
        for row, why in (((*RENEWED[0][:8], ""), "is no row"), (("US$", *RENEWED[0][1:]), "pesos only")):
            with self.subTest(why), self.assertRaisesRegex(cert.CertificateError, why):
                self.read([row, RENEWED[1]])

    def test_another_banks_certificate_is_not_ours(self) -> None:
        with self.assertRaisesRegex(cert.CertificateError, "not a Santander"):
            self.read(issuer="Sintetico")

    def test_output_holds_to_the_shared_schema_and_names_the_unreadable(self) -> None:
        bad = Path(self._tmp.name) / "bad.pdf"
        bad.write_bytes(b"no pdf")
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            self.assertEqual(cert.main([str(write_certificate(self.path)), str(bad)]), 0)
        printed = json.loads(out.getvalue())
        validate(printed, load_schema("parsed-term-deposit-certificates"))
        self.assertEqual([c["parse_status"] for c in printed["certificates"]], ["ok", "error"])


if __name__ == "__main__":
    unittest.main()
