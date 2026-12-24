#!/usr/bin/env python3
"""International (USD) statement row parsing — synthetic text only.

  python3 ingest/python/parse_cc_statement_intl_test.py
"""
from __future__ import annotations

import importlib.util
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

# Synthetic card registry (see ccCardsFixture.json) — never the personal cfraser/cc-cards.json.
os.environ["NW_TRACKER_CC_CARDS"] = str(
    Path(__file__).resolve().parents[2] / "server" / "src" / "test" / "ccCardsFixture.json"
)

SCRIPT = Path(__file__).resolve().parent / "parse-cc-statement-pdfs.py"
spec = importlib.util.spec_from_file_location("parse_cc_statement_pdfs_intl", SCRIPT)
mod = importlib.util.module_from_spec(spec)
assert spec.loader is not None
sys.modules["parse_cc_statement_pdfs_intl"] = mod
spec.loader.exec_module(mod)

import cc_statement_reconcile as reconcile  # noqa: E402  (on the path the parser module set)


class CreditReadTwiceTest(unittest.TestCase):
    def test_a_credit_whose_label_the_vertical_text_lost_is_the_table_s_row(self) -> None:
        base = {"transaction_date": "04/07/2031", "amount_usd": -7.25, "country": "GB", "layout": "international_usd"}
        rows = mod._merge_intl_parsed_rows(
            [{**base, "merchant": "CIUDAD CLIENTE"}], [{**base, "merchant": "NOTA DE CREDITO"}]
        )
        self.assertEqual([r["merchant"] for r in rows], ["NOTA DE CREDITO"])


class StatementIssuerTest(unittest.TestCase):
    """A statement's issuer comes from where it came from (its filed path, or the uploading account), never its text."""

    def test_the_corpus_walk_reads_the_issuer_from_the_filed_name(self) -> None:
        self.assertEqual(mod.card_group_for_pdf_name("2031-01-26 estado de cuenta tarjeta 4343.pdf"), "BCI")
        self.assertEqual(mod.card_group_for_pdf_name("2031-01-26 estado de cuenta tarjeta 4141.pdf"), "B")
        self.assertEqual(mod.card_group_for_pdf_name("2031-01-26 estado de cuenta tarjeta usd 4141.pdf"), "INTL")
        self.assertEqual(mod.card_group_for_pdf_name("2031-01-26 estado de cuenta tarjeta 4545.pdf"), "A")
        self.assertEqual(mod.issuer_of_card_group("BCI"), reconcile.ISSUER_BCI)
        for group in ("A", "B", "INTL"):
            self.assertEqual(mod.issuer_of_card_group(group), reconcile.ISSUER_SANTANDER)

    def test_a_side_run_takes_the_issuer_it_is_given_whatever_the_name(self) -> None:
        self.assertEqual(mod.card_group_for_pdf_name("155000000.pdf", reconcile.ISSUER_BCI), "BCI")
        self.assertEqual(mod.card_group_for_pdf_name("upload 4343.pdf", reconcile.ISSUER_SANTANDER), "A")
        with mock.patch.dict(os.environ, {mod.CC_PARSE_ISSUER_ENV: "bci"}):
            self.assertEqual(mod.side_run_issuer(), reconcile.ISSUER_BCI)
        with mock.patch.dict(os.environ, {mod.CC_PARSE_ISSUER_ENV: "cmr"}):
            with self.assertRaises(SystemExit):
                mod.side_run_issuer()
        with mock.patch.dict(os.environ, {mod.CC_PARSE_ISSUER_ENV: ""}):
            self.assertIsNone(mod.side_run_issuer())

    def test_a_lider_statement_is_parsed_by_its_issuer_not_its_text(self) -> None:
        # A Santander-looking page given as BCI takes the BCI layout without reading the PDF.
        page = "ESTADO DE CUENTA INTERNACIONAL\nMONTO US$ 1,00\n"
        self.assertEqual(mod.choose_parser(Path("/nonexistent.pdf"), reconcile.ISSUER_BCI, page), "compact")
        self.assertEqual(mod.choose_parser(Path("/nonexistent.pdf"), reconcile.ISSUER_SANTANDER, page), "international_usd")


class SourcePdfOnDiskTest(unittest.TestCase):
    """A statement is recorded under the name of the file it was read from, and that file exists."""

    def test_a_statement_named_after_its_file_passes(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            pdf = Path(tmp) / "2031-01-26 estado de cuenta tarjeta usd 4141.pdf"
            pdf.write_bytes(b"%PDF")
            mod.assert_source_pdfs_on_disk({pdf.name: {"pdf_path": str(pdf)}})

    def test_a_name_no_file_has_stops_the_run_naming_it(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            pdf = Path(tmp) / "2031-02-10 estado de cuenta tarjeta usd 4141.pdf"
            pdf.write_bytes(b"%PDF")
            recorded = "2031-01-26 estado de cuenta tarjeta usd 4141.pdf"
            with self.assertRaisesRegex(RuntimeError, f"not on disk: {recorded}"):
                mod.assert_source_pdfs_on_disk({recorded: {"pdf_path": str(pdf)}})
            pdf.unlink()
            with self.assertRaisesRegex(RuntimeError, "1 statement"):
                mod.assert_source_pdfs_on_disk({pdf.name: {"pdf_path": str(pdf)}})


class BciPagoRowTest(unittest.TestCase):
    """A BCI PAGO row is a section-3 credit; any other place or sign is named (synthetic)."""

    HEAD = ["2. PERIODO ACTUAL", "1. Total Operaciones  $ 10.000", "SANTIAGO CL 05/12/2036 TIENDA UNO (T) $ 10.000", "$ 10.000"]
    SECTION3 = "3. Cargos / Comisiones, Impuestos / Abonos"
    TAIL = ["Monto Total Facturado  $ 10.000"]

    def _parse(self, lines):
        return mod.parse_bci_lider_document("\n".join(lines))

    def test_a_section_3_payment_is_a_negative_line(self) -> None:
        rows = self._parse([*self.HEAD, self.SECTION3, "30/11/2036 PAGO $ -95.000", "$ -95.000", *self.TAIL])
        pago = [r for r in rows if r["merchant"] == "PAGO"]
        self.assertEqual([(r["layout"], r["amount_clp"]) for r in pago], [("bci_lider_cargos", -95000)])

    def test_a_payment_whose_section_header_was_not_read_stops_the_parse(self) -> None:
        with self.assertRaisesRegex(ValueError, "PAGO credit outside section 3"):
            self._parse([*self.HEAD, "30/11/2036 PAGO $ -95.000", "$ -95.000", *self.TAIL])

    def test_a_section_3_payment_that_is_no_credit_stops_the_parse(self) -> None:
        with self.assertRaisesRegex(ValueError, "section-3 PAGO row that is no credit"):
            self._parse([*self.HEAD, self.SECTION3, "30/11/2036 PAGO $ 95.000", *self.TAIL])

    def test_a_payment_whose_amount_does_not_read_stops_the_parse(self) -> None:
        with self.assertRaisesRegex(ValueError, "no printed amount"):
            self._parse([*self.HEAD, self.SECTION3, "30/11/2036 PAGO $ -95.00", *self.TAIL])


class VerticalChunkRowTest(unittest.TestCase):
    """pdftotext's raw rendering: a chunk is a statement line only when it holds one printed
    line's two amounts and no page counter; any other chunk's row never survives the merge."""

    def _kept(self, chunk, fecha):
        row = mod._parse_international_vertical_chunk(chunk, fecha)
        return mod._merge_intl_parsed_rows([row] if row else [], [])

    def test_one_printed_line_is_a_row(self) -> None:
        rows = self._kept(["TIENDA DEMO", "CIUDAD DEMO", "GB", "10,00", "12,50"], "01/01/24")
        self.assertEqual(len(rows), 1)
        self.assertAlmostEqual(rows[0]["amount_usd"], 12.5)
        self.assertAlmostEqual(rows[0]["amount_orig"], 10.0)
        self.assertEqual(rows[0]["country"], "GB")
        self.assertNotIn(mod.VERTICAL_MULTI_LINE, rows[0])

    def test_a_payment_whose_us_cell_moved_below_the_section_header_is_not_a_row(self) -> None:
        # The chunk holds only the origin column (printed unsigned); read as the US$ it was a
        # positive «ABONO DE DIVISAS» beside the real negative one from the layout rendering.
        self.assertEqual(
            self._kept(["ABONO DE DIVISAS", "CH", "25,00", "Demo.com/bill"], "02/01/24"), []
        )

    def test_the_page_counter_glued_to_a_page_s_last_row_is_not_a_row(self) -> None:
        # «3 DE 5» printed as «3» and «DE 5»: the page number read as the US$ amount.
        chunk = ["TIENDA DEMO", "CIUDAD DEMO", "GB", "10,00", "12,50", "3", "DE 5"]
        self.assertEqual(self._kept(chunk, "03/01/24"), [])

    def test_a_chunk_across_a_page_break_is_not_a_row(self) -> None:
        # The page number printed before the chunk's date; its «DE 2» still marks the break.
        self.assertEqual(self._kept(["TIENDA DEMO", "DE 2", "US", "8,00", "8,00"], "05/01/24"), [])

    def test_a_page_s_right_hand_columns_dumped_after_its_last_row_are_not_a_row(self) -> None:
        # The last row's chunk swallowed the next lines' country and amount cells; taking its
        # last two amounts paired this merchant with another line's US$.
        chunk = [
            "TIENDA DEMO",
            "US",
            "5.000,00",
            "5,50",
            "US",
            "20,00",
            "-20,00",
            "CH",
            "30,00",
            "-30,00",
        ]
        self.assertEqual(self._kept(chunk, "04/01/24"), [])


class MergeOrderTest(unittest.TestCase):
    def test_a_refused_vertical_row_keeps_the_order_the_layout_row_takes(self) -> None:
        # The layout row it shares a slot with replaces it in place, so the statement's rows
        # keep their order (and the row ids derived from it).
        vertical = mod._parse_international_vertical_chunk(
            ["TIENDA DEMO", "ES", "7,00", "7,00", "ES", "3,00", "3,00"], "06/01/24"
        )
        assert vertical is not None
        self.assertTrue(vertical.get(mod.VERTICAL_MULTI_LINE))
        layout = [
            mod._parse_intl_layout_table_line(
                "06/01/24   OTRA TIENDA          CIUDAD DEMO   ES      2,00      2,00"
            ),
            mod._parse_intl_layout_table_line(
                "06/01/24   TIENDA DEMO          CIUDAD DEMO   ES      3,00      3,00"
            ),
        ]
        rows = mod._merge_intl_parsed_rows([vertical], layout)
        self.assertEqual([r["amount_usd"] for r in rows], [3.0, 2.0])
        self.assertTrue(all(mod.VERTICAL_MULTI_LINE not in r for r in rows))


class LayoutLineCountryTest(unittest.TestCase):
    def test_a_two_letter_city_before_the_country_is_not_the_country(self) -> None:
        line = (
            "07/01/24   AEROLINEA DEMO 0000000000001              AB           NL      "
            "50,00     58,90"
        )
        row = mod._parse_intl_layout_table_line(line)
        self.assertIsNotNone(row)
        assert row is not None
        self.assertEqual(row["country"], "NL")
        self.assertEqual(row["place"], "AB")
        self.assertAlmostEqual(row["amount_usd"], 58.9)
        self.assertAlmostEqual(row["amount_orig"], 50.0)


class StatementRowsTest(unittest.TestCase):
    def test_a_payment_is_one_negative_line(self) -> None:
        vertical = "\n".join(
            [
                "1. TOTAL OPERACIONES",
                "12,00",
                "08/01/2024",
                "TIENDA DEMO",
                "US",
                "12,00",
                "12,00",
                "09/01/2024",
                "ABONO DE DIVISAS",
                "CH",
                "25,00",
                "Demo.com/bill",
                "3. CARGOS, COMISIONES, IMPUESTOS Y ABONO",
                "EMISOR",
                "-25,00",
            ]
        )
        layout = "\n".join(
            [
                "                    1. TOTAL OPERACIONES                                12,00",
                "     08/01/2024   TIENDA DEMO                     Demo.com/bill     US        12,00       12,00",
                "                    3. CARGOS, COMISIONES, IMPUESTOS Y ABONO           -25,00",
                "     09/01/2024   ABONO DE DIVISAS                                  CH        25,00      -25,00",
            ]
        )
        rows = mod.parse_international_usd_document(vertical, layout)
        abonos = [r for r in rows if r["merchant"] == "ABONO DE DIVISAS"]
        self.assertEqual([r["amount_usd"] for r in abonos], [-25.0])
        self.assertEqual(len(rows), 2)


class SameDaySameAmountLinesTest(unittest.TestCase):
    """Lines of one day and one dollar amount the statement prints are each a line, from the merge
    of the two renderings through the reconcile: twin subscriptions (one of them keyed `#dup1`,
    whichever the reconcile meets first) and two shops at one price."""

    STATEMENT = "2036-06-23 estado de cuenta tarjeta usd 4141.pdf"
    COMPRAS = "1. TOTAL OPERACIONES"
    LINES = [
        # (day, merchant, place, country, origin, US$)
        ("20/06/36", "TIENDA DEMO", "Demo.com/bill", "US", "9,99", "9,99"),
        ("20/06/36", "TIENDA DEMO", "Demo.com/bill", "US", "9,99", "9,99"),
        ("21/06/36", "TIENDA DEMO", "Demo.com/bill", "US", "9,99", "9,99"),
        ("22/06/36", "AEROLINEA DEMO 0001", "CIUDAD DEMO", "FR", "80,00", "87,50"),
        ("22/06/36", "AEROLINEA DEMO 0002", "CIUDAD DEMO", "FR", "80,00", "87,50"),
    ]

    def _renderings(self):
        total = "204,97"
        vertical = [self.COMPRAS, total]
        layout = [f"                    {self.COMPRAS}                                {total}"]
        for day, merchant, place, country, orig, usd in self.LINES:
            vertical += [day, merchant, place, country, orig, usd]
            layout.append(f"     {day}   {merchant:<30}  {place:<16}  {country}        {orig:>6}      {usd:>6}")
        return "\n".join(vertical), "\n".join(layout)

    def _corpus_rows(self):
        """The rows the corpus run hands the reconcile: emitted, keyed with `#dupN` in parse order."""
        vertical, layout = self._renderings()
        parsed = mod.parse_international_usd_document(vertical, layout)
        meta = {"currency": "usd", "statement_date": "23/06/2036", "card_last4": "4141"}
        rows = mod.rows_from_parse_payload(
            effective_group="INTL", source_pdf=self.STATEMENT, meta=meta, parsed=parsed
        )
        seen = {}
        for r in rows:
            dk = mod.row_dedupe_key("INTL", mod._row_to_pr(r))
            n = seen.get(dk, 0)
            seen[dk] = n + 1
            r["dedupe_key"] = f"{dk}#dup{n}" if n else dk
            r["is_duplicate_across_statements"] = "false"
        return rows

    def test_the_merge_keeps_every_printed_line(self) -> None:
        vertical, layout = self._renderings()
        # Each rendering reads all five lines on its own, so the merge meets every line twice.
        self.assertEqual(len(mod._parse_international_layout_document(layout)), 5)
        self.assertEqual(len(mod.parse_international_usd_document(vertical, "")), 5)
        rows = self._corpus_rows()
        self.assertEqual(len(rows), 5)
        twins = [r for r in rows if r["transaction_date"] == "20/06/36"]
        self.assertEqual(sorted("#dup" in r["dedupe_key"] for r in twins), [False, True])

    def test_the_reconcile_counts_every_line_whichever_twin_comes_first(self) -> None:
        rows = self._corpus_rows()
        dup_first = sorted(rows, key=lambda r: "#dup" not in r["dedupe_key"])
        self.assertIn("#dup", dup_first[0]["dedupe_key"])
        for order in (rows, dup_first, list(reversed(rows))):
            sums = reconcile.sum_parsed_sections(order, mod.parse_clp_amount, mod.parse_usd_amount)
            self.assertAlmostEqual(sums["parsed_operaciones"], 204.97, places=6)
            vertical, layout = self._renderings()
            full = f"{vertical}\nTOTAL DE COMPRAS Y CARGOS US$ 204,97"
            result = reconcile.reconcile_statement(
                self.STATEMENT, {"currency": "usd"}, order, full, mod.parse_clp_amount, mod.parse_usd_amount,
                issuer=reconcile.ISSUER_SANTANDER, layout_text=layout
            )
            self.assertEqual(result.skip_reason, "")
            self.assertTrue(result.ok, result.mismatch_summary())
            self.assertEqual(result.row_count, 5)


class PrintedOriginTest(unittest.TestCase):
    """MONTO MONEDA ORIGEN reaches the CSV as printed; its currency is the importer's call."""

    @staticmethod
    def _emit(row):
        return mod.emit_row(
            card_group="INTL",
            source_pdf="demo usd.pdf",
            meta={"currency": "usd"},
            pr=row,
            raw_line="",
            row_id="demo-1",
        )

    def test_a_grouped_origin_is_read_whole_and_emitted_as_printed(self) -> None:
        row = mod._parse_intl_layout_table_line(
            "08/01/24   TIENDA DEMO          CIUDAD DEMO   GB      18.250,00      19,21"
        )
        assert row is not None
        self.assertEqual(row["amount_orig"], 18250.0)
        emitted = self._emit(row)
        self.assertEqual(emitted["amount_orig"], "18.250,00")
        self.assertEqual(emitted["orig_currency"], "")

    def test_a_dollar_origin_keeps_its_cents(self) -> None:
        row = mod._parse_international_vertical_chunk(["TIENDA DEMO", "US", "4,25", "4,25"], "09/01/24")
        assert row is not None
        self.assertEqual(row["amount_orig"], 4.25)
        self.assertEqual(self._emit(row)["amount_orig"], "4,25")

    def test_the_country_names_no_currency(self) -> None:
        for country in ("US", "NL", "GB", "CH", "ES", "AR"):
            with self.subTest(country=country):
                row = mod._build_intl_row("10/01/24", "TIENDA DEMO", country, "10,00", "12,50")
                assert row is not None
                self.assertNotIn("orig_currency", row)
                self.assertEqual(self._emit(row)["orig_currency"], "")

    def test_an_origin_that_is_not_a_printed_amount_stops_the_parse(self) -> None:
        row = mod._build_intl_row("11/01/24", "TIENDA DEMO", "US", "12.34", "12,34")
        assert row is not None
        self.assertIsNone(row["amount_orig"])
        with self.assertRaisesRegex(ValueError, "not a printed amount"):
            self._emit(row)


if __name__ == "__main__":
    unittest.main()
