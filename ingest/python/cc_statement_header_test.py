#!/usr/bin/env python3
"""A card statement's header and the file name built from it — synthetic text only."""
from __future__ import annotations

import unittest

import cc_statement_header as header


class StatementFileNameTest(unittest.TestCase):
    """The one builder of a card statement's file name, and the one date it uses."""

    def test_a_peso_and_a_dollar_statement_are_named_by_their_close(self) -> None:
        meta = {"statement_date": "23/06/2036", "period_to": "23/06/2036", "pay_by": "10/07/2036", "card_last4": "4141"}
        self.assertEqual(header.cc_statement_file_name(meta, False), "2036-06-23 estado de cuenta tarjeta 4141.pdf")
        self.assertEqual(header.cc_statement_file_name(meta, True), "2036-06-23 estado de cuenta tarjeta usd 4141.pdf")

    def test_a_lider_statement_is_named_by_its_period_s_last_day(self) -> None:
        meta = {
            "card_product": header.CARD_PRODUCT_LIDER_BCI,
            "statement_date": "28/10/2036",
            "period_to": "26/10/2036",
            "card_last4": "4343",
        }
        self.assertEqual(header.cc_statement_file_name(meta, False), "2036-10-26 estado de cuenta tarjeta 4343.pdf")

    def test_the_pay_by_never_names_a_statement(self) -> None:
        with self.assertRaisesRegex(ValueError, "no close date"):
            header.cc_statement_file_name({"pay_by": "10/07/2036", "card_last4": "4141"}, True)

    def test_a_card_that_is_not_four_digits_is_refused(self) -> None:
        with self.assertRaisesRegex(ValueError, "four digits"):
            header.cc_statement_file_name({"statement_date": "23/06/2036", "card_last4": "41"}, False)

    def test_a_statement_with_no_card_read_is_named_without_one(self) -> None:
        self.assertEqual(
            header.cc_statement_file_name({"statement_date": "23/06/2036"}, False),
            "2036-06-23 estado de cuenta tarjeta.pdf",
        )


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
    def _settled(self, body: str, layout: str = "", source_pdf: str = "TC_INT-1_2.pdf") -> dict:
        meta = header.read_statement_header(body, source_pdf)
        header.settle_statement_header(meta, layout, source_pdf)
        return meta

    def test_a_close_printed_below_its_label_is_read_and_the_pay_by_is_not_taken_for_it(self) -> None:
        meta = self._settled(INTL_CLOSE_BELOW_ITS_LABEL)
        self.assertEqual(
            (meta["statement_date"], meta["period_to"], meta["pay_by"], meta["card_last4"]),
            ("23/06/2036", "23/06/2036", "10/07/2036", "4141"),
        )
        self.assertEqual(header.statement_close_iso(meta), "2036-06-23")

    def test_a_header_stating_only_its_pay_by_has_no_close(self) -> None:
        meta = self._settled("ESTADO DE CUENTA INTERNACIONAL\nPAGAR HASTA 10/07/2036\nMONTO US$ 12,50")
        self.assertEqual((meta["statement_date"], meta["pay_by"]), ("", "10/07/2036"))
        self.assertIsNone(header.statement_close_iso(meta))

    def test_the_close_is_the_period_s_last_day_and_the_layout_text_replaces_the_body_s(self) -> None:
        body = "FECHA ESTADO DE CUENTA 25/09/2026\nNUMERO DE TARJETA XXXX XXXX XXXX 4141"
        layout = "PERIODO FACTURADO 31/08/2026 30/09/2026\nPAGAR HASTA 15/10/2026"
        meta = self._settled(body, layout)
        self.assertEqual(
            (meta["statement_date"], meta["period_from"], meta["period_to"], meta["pay_by"]),
            ("30/09/2026", "31/08/2026", "30/09/2026", "15/10/2026"),
        )

    def test_a_filed_name_dates_a_statement_whose_text_prints_no_close(self) -> None:
        meta = self._settled("ESTADO DE CUENTA", source_pdf="2026-09-30 estado de cuenta tarjeta 4141.pdf")
        self.assertEqual(meta["statement_date"], "30/09/2026")

    def test_international_text(self) -> None:
        self.assertTrue(header.is_international_statement_text(INTL_CLOSE_BELOW_ITS_LABEL))
        self.assertFalse(header.is_international_statement_text("ESTADO DE CUENTA NACIONAL DE TARJETA DE CREDITO"))


class CardLast4Test(unittest.TestCase):
    def test_masked_and_printed_in_full(self) -> None:
        self.assertEqual(header.extract_card_last4("NUMERO DE TARJETA XXXX XXXX XXXX 4141"), "4141")
        self.assertEqual(header.extract_card_last4("Numero tarjeta XXXXXXXXXXXX4343"), "4343")
        self.assertEqual(header.extract_card_last4("Nº DE TARJETA DE CRÉDITO\nTITULAR\n0000 1111 2222 4141\n"), "4141")
        self.assertEqual(header.extract_card_last4("CONTRATO DE TARJETA DE CRÉDITO\n2024 2025"), "")


if __name__ == "__main__":
    unittest.main()
