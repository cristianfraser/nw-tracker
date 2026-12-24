#!/usr/bin/env python3
"""A card statement's header and the file name built from it — synthetic text only."""
from __future__ import annotations

import json
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import cc_statement_header as header

CASES = Path(__file__).resolve().parents[2] / "server" / "contracts" / "data" / "ccStatementFileNameCases.json"


class StatementFileNameTest(unittest.TestCase):
    """The one builder of a card statement's file name, held to the cases the TypeScript builder asserts."""

    def test_the_shared_cases(self) -> None:
        cases = json.loads(CASES.read_text(encoding="utf-8"))["cases"]
        self.assertGreater(len(cases), 5)
        for case in cases:
            args = (case["period_to"], case["usd"], case["card_last4"])
            with self.subTest(case["why"]):
                if case.get("error"):
                    with self.assertRaisesRegex(ValueError, "card statement"):
                        header.cc_statement_file_name(*args)
                else:
                    self.assertEqual(header.cc_statement_file_name(*args), case["name"])


#: The dollar header as the text lists it: the close on a line of its own, some lines below its
#: label, with a figure in between; the pay-by inline.
INTL_CLOSE_BELOW_ITS_LABEL = "\n".join(
    [
        "ESTADO DE CUENTA INTERNACIONAL",
        "TARJETA DE CREDITO XXXX XXXX XXXX 4141",
        "FECHA ESTADO DE CUENTA",
        "CUPO TOTAL US$ 5.000,00",
        "23/06/2036",
        "PAGAR HASTA 10/07/2036",
        "MONTO US$ 12,50",
    ]
)


class StatementHeaderTest(unittest.TestCase):
    def _settled(self, body: str, layout: str = "") -> dict:
        meta = header.read_statement_header(body)
        header.settle_statement_header(meta, layout)
        return meta

    def test_a_close_printed_below_its_label_is_read_and_the_pay_by_is_not_taken_for_it(self) -> None:
        meta = self._settled(INTL_CLOSE_BELOW_ITS_LABEL)
        self.assertEqual(
            (meta["statement_date"], meta["period_to"], meta["pay_by"], meta["card_last4"]),
            ("23/06/2036", "23/06/2036", "10/07/2036", "4141"),
        )

    def test_a_header_stating_only_its_pay_by_has_no_close(self) -> None:
        meta = self._settled("ESTADO DE CUENTA INTERNACIONAL\nPAGAR HASTA 10/07/2036\nMONTO US$ 12,50")
        self.assertEqual((meta["statement_date"], meta["period_to"], meta["pay_by"]), ("", "", "10/07/2036"))

    def test_the_close_is_the_period_s_last_day_and_the_layout_text_replaces_the_body_s(self) -> None:
        body = "FECHA ESTADO DE CUENTA 25/09/2026\nNUMERO DE TARJETA XXXX XXXX XXXX 4141"
        layout = "PERIODO FACTURADO 31/08/2026 30/09/2026\nPAGAR HASTA 15/10/2026"
        meta = self._settled(body, layout)
        self.assertEqual(
            (meta["statement_date"], meta["period_from"], meta["period_to"], meta["pay_by"]),
            ("30/09/2026", "31/08/2026", "30/09/2026", "15/10/2026"),
        )

    def test_a_pay_by_right_below_the_statement_date_label_is_not_the_close(self) -> None:
        for text in (
            "FECHA ESTADO DE CUENTA\nPAGAR HASTA 10/07/2036",
            "FECHA ESTADO DE CUENTA PAGAR HASTA 10/07/2036",
            "PAGAR HASTA 10/07/2036 FECHA ESTADO DE CUENTA",
            "PAGAR HASTA\n10/07/2036\nFECHA ESTADO DE CUENTA",
        ):
            with self.subTest(text), self.subTest(text + " (layout)"):
                for meta in (self._settled(text), self._settled("ESTADO DE CUENTA", text)):
                    self.assertEqual(
                        (meta["statement_date"], meta["period_to"], meta["pay_by"]), ("", "", "10/07/2036")
                    )

    def test_a_close_printed_before_or_after_its_label_is_still_read_beside_a_pay_by(self) -> None:
        for text in (
            "23/06/2036 FECHA ESTADO DE CUENTA\nPAGAR HASTA 10/07/2036",
            "PAGAR HASTA 10/07/2036\nFECHA ESTADO DE CUENTA 23/06/2036",
        ):
            with self.subTest(text):
                meta = self._settled(text)
                self.assertEqual((meta["statement_date"], meta["pay_by"]), ("23/06/2036", "10/07/2036"))

    def test_a_pay_by_never_ends_a_period(self) -> None:
        for text, period in (
            ("PERIODO FACTURADO DESDE 24/05/2036\nPAGAR HASTA 10/07/2036", ("24/05/2036", "")),
            ("PERIODO FACTURADO HASTA 23/06/2036\nPAGAR HASTA 10/07/2036", ("", "23/06/2036")),
            ("PERIODO FACTURADO\nPAGAR HASTA 10/07/2036", ("", "")),
        ):
            with self.subTest(text):
                for meta in (self._settled(text), self._settled("ESTADO DE CUENTA", text)):
                    self.assertEqual((meta["period_from"], meta["period_to"]), period)
                    self.assertEqual(meta["pay_by"], "10/07/2036")
                    self.assertNotEqual(meta["statement_date"], "10/07/2036")

    def test_no_close_is_read_from_a_file_name(self) -> None:
        # The readers take text only: nothing a file is called can date it.
        meta = self._settled("ESTADO DE CUENTA\n2026-09-30 estado de cuenta tarjeta 4141.pdf")
        self.assertEqual((meta["statement_date"], meta["period_to"]), ("", ""))

    def test_international_text(self) -> None:
        self.assertTrue(header.is_international_statement_text(INTL_CLOSE_BELOW_ITS_LABEL))
        self.assertFalse(header.is_international_statement_text("ESTADO DE CUENTA NACIONAL DE TARJETA DE CREDITO"))


class LayoutTextTest(unittest.TestCase):
    def test_a_pdf_the_tool_cannot_read_raises_naming_it(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            pdf = Path(tmp) / "TC_INT-1_2.pdf"
            pdf.write_bytes(b"not a pdf")
            with self.assertRaisesRegex(RuntimeError, "TC_INT-1_2.pdf"):
                header.pdftotext_layout_full(pdf)

    def test_a_missing_tool_raises(self) -> None:
        with mock.patch.object(subprocess, "run", side_effect=FileNotFoundError("pdftotext")):
            with self.assertRaisesRegex(RuntimeError, "TC_INT-1_2.pdf"):
                header.pdftotext_layout_full(Path("TC_INT-1_2.pdf"))


class CardLast4Test(unittest.TestCase):
    def test_masked_and_printed_in_full(self) -> None:
        self.assertEqual(header.extract_card_last4("NUMERO DE TARJETA XXXX XXXX XXXX 4141"), "4141")
        self.assertEqual(header.extract_card_last4("Numero tarjeta XXXXXXXXXXXX4343"), "4343")
        self.assertEqual(header.extract_card_last4("Nº DE TARJETA DE CRÉDITO\nTITULAR\n0000 1111 2222 4141\n"), "4141")
        self.assertEqual(header.extract_card_last4("CONTRATO DE TARJETA DE CRÉDITO\n2024 2025"), "")


if __name__ == "__main__":
    unittest.main()
